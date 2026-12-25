import sharp from 'sharp';
import type { Locator, Page } from 'playwright';

export interface TrackPoint {
  x: number;
  y: number;
  t: number;
}

export interface SliderMatchResult {
  /** 换算到浏览器展示宽度（默认 340）后的水平拖动距离 */
  offset: number;
  /** 模板匹配在裁剪图中的像素偏移 */
  bestX: number;
  /** 归一化相关系数，越高越可信 */
  confidence: number;
}

export interface SliderOffsetInput {
  top: number;
  cropHeight: number;
  browserWidth?: number;
  browserHeight?: number;
}

/**
 * 滑块验证码识别与拖动。
 *
 * Windows 版本使用 opencv4nodejs（需要本机编译 OpenCV）；Linux 服务改用 sharp 解码图片，
 * 在 Node 中实现灰度化、Sobel 边缘提取和归一化模板匹配，避免本地原生编译依赖。
 */
export class CaptchaSlider {
  async getSliderOffsetFromBuffers(
    backgroundImage: Buffer,
    slideImage: Buffer,
    input: SliderOffsetInput,
  ): Promise<SliderMatchResult> {
    const browserWidth = input.browserWidth ?? 340;
    const browserHeight = input.browserHeight ?? 212;
    const cropHeight = input.cropHeight;

    const bgMeta = await sharp(backgroundImage).metadata();
    const actualWidth = bgMeta.width ?? 0;
    const actualHeight = bgMeta.height ?? 0;
    if (!actualWidth || !actualHeight) {
      throw new Error('无法获取验证码背景图尺寸');
    }

    const scaleY = actualHeight / browserHeight;
    const cropTop = Math.max(
      0,
      Math.min(actualHeight - 1, Math.round(input.top * scaleY)),
    );
    const cropPixelHeight = Math.max(
      1,
      Math.min(actualHeight - cropTop, Math.round(cropHeight * scaleY)),
    );

    const cropped = await sharp(backgroundImage)
      .extract({
        left: 0,
        top: cropTop,
        width: actualWidth,
        height: cropPixelHeight,
      })
      .flatten({ background: '#000000' })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const slideRaw = await sharp(slideImage)
      .flatten({ background: '#000000' })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const slideWidth = slideRaw.info.width;
    const slideHeight = slideRaw.info.height;

    let bgGray = cropped.data;
    let bgWidth = cropped.info.width;
    let bgHeight = cropped.info.height;

    // 裁剪高度异常时退回到整张背景图，避免模板比背景还高
    if (slideHeight > bgHeight || slideWidth > bgWidth) {
      const full = await sharp(backgroundImage)
        .flatten({ background: '#000000' })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
      bgGray = full.data;
      bgWidth = full.info.width;
      bgHeight = full.info.height;
    }
    if (slideWidth > bgWidth || slideHeight > bgHeight) {
      throw new Error(
        `滑块图片尺寸（${slideWidth}x${slideHeight}）大于背景图（${bgWidth}x${bgHeight}）`,
      );
    }

    const bgEdges = sobelEdges(bgGray, bgWidth, bgHeight);
    const slideEdges = sobelEdges(slideRaw.data, slideWidth, slideHeight);
    const match = matchEdges(bgEdges, bgWidth, bgHeight, slideEdges, slideWidth, slideHeight);

    return {
      offset: Math.round((match.bestX / bgWidth) * browserWidth),
      bestX: match.bestX,
      confidence: match.confidence,
    };
  }

  /** 生成模拟人类的滑块拖动轨迹 */
  generateHumanTrack(distance: number): TrackPoint[] {
    const target = Math.max(1, Math.round(distance));
    const track: TrackPoint[] = [];
    let current = 0;
    let t = 0;
    let v = 0;
    const dt = 16;
    const mid = target * 0.7;
    let guard = 0;
    while (current < target && guard < 500) {
      guard += 1;
      const a = current < mid ? 2 : -3;
      v += a * (dt / 1000);
      if (v < 1) v = 1 + Math.random();
      let move = v + Math.random() * 0.5;
      if (current + move > target) move = target - current;
      current += move;
      t += dt;
      track.push({
        x: Math.round(current),
        y: Math.round(Math.random() * 2 - 1),
        t,
      });
    }
    for (let i = 0; i < 3; i += 1) {
      t += dt;
      track.push({
        x: target + (Math.random() * 2 - 1),
        y: Math.random() * 2 - 1,
        t,
      });
    }
    return track;
  }

  /** 按轨迹拖动验证码滑块 */
  async dragSliderWithTrack(
    page: Page,
    slider: Locator,
    track: TrackPoint[],
  ): Promise<void> {
    if (!Array.isArray(track) || track.length === 0) {
      throw new Error('拖动轨迹为空');
    }
    // 验证码滑块有时是 <img>，默认可能触发浏览器原生拖拽图片而不是 mousemove 事件
    await slider
      .evaluate((element) => {
        const target = element as HTMLElement & { draggable?: boolean };
        target.draggable = false;
        target.style.userSelect = 'none';
        target.style.setProperty('-webkit-user-drag', 'none');
        const doc = target.ownerDocument as Document & { __bpDragGuard?: boolean };
        if (!doc.__bpDragGuard) {
          doc.__bpDragGuard = true;
          doc.addEventListener('dragstart', (event) => event.preventDefault(), true);
        }
      })
      .catch(() => undefined);
    const box = await slider.boundingBox();
    if (!box) throw new Error('未找到滑块位置');
    const startX = box.x + box.width / 2;
    const startY = box.y + box.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    try {
      let previousT = 0;
      for (const point of track) {
        await page.mouse.move(startX + point.x, startY + point.y, { steps: 2 });
        const wait = Math.min(Math.max(point.t - previousT, 4), 50);
        previousT = point.t;
        await page.waitForTimeout(wait);
      }
    } finally {
      await page.mouse.up().catch(() => undefined);
    }
  }
}

function sobelEdges(gray: Buffer, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let y = 1; y < height - 1; y += 1) {
    const row = y * width;
    const prev = (y - 1) * width;
    const next = (y + 1) * width;
    for (let x = 1; x < width - 1; x += 1) {
      const gx =
        -gray[prev + x - 1] -
        2 * gray[prev + x] -
        gray[prev + x + 1] +
        gray[next + x - 1] +
        2 * gray[next + x] +
        gray[next + x + 1];
      const gy =
        -gray[prev + x - 1] -
        2 * gray[row + x - 1] -
        gray[next + x - 1] +
        gray[prev + x + 1] +
        2 * gray[row + x + 1] +
        gray[next + x + 1];
      const magnitude = Math.sqrt(gx * gx + gy * gy);
      if (magnitude >= 40) {
        out[row + x] = Math.min(255, Math.round(magnitude));
      }
    }
  }
  return out;
}

function matchEdges(
  bg: Uint8Array,
  bgWidth: number,
  bgHeight: number,
  slide: Uint8Array,
  slideWidth: number,
  slideHeight: number,
): { bestX: number; confidence: number } {
  let templateNorm2 = 0;
  const edgeIndices: number[] = [];
  const edgeWeights: number[] = [];
  for (let i = 0; i < slide.length; i += 1) {
    const value = slide[i];
    if (value > 0) {
      templateNorm2 += value * value;
      edgeIndices.push(i);
      edgeWeights.push(value);
    }
  }

  // 滑块图几乎没有边缘点时退回整图匹配
  const useAllPixels = edgeIndices.length < 16;
  if (useAllPixels) {
    templateNorm2 = 0;
    for (let i = 0; i < slide.length; i += 1) {
      const value = slide[i] || 16;
      templateNorm2 += value * value;
      edgeIndices.push(i);
      edgeWeights.push(value);
    }
  }

  const rowSize = bgWidth + 1;
  const integral = new Float64Array(rowSize * (bgHeight + 1));
  for (let y = 0; y < bgHeight; y += 1) {
    let rowSum = 0;
    const bgRow = y * bgWidth;
    const prevIntegralRow = y * rowSize;
    const currIntegralRow = (y + 1) * rowSize;
    for (let x = 0; x < bgWidth; x += 1) {
      const value = bg[bgRow + x];
      rowSum += value * value;
      integral[currIntegralRow + x + 1] = integral[prevIntegralRow + x + 1] + rowSum;
    }
  }

  const maxX = bgWidth - slideWidth;
  const maxY = bgHeight - slideHeight;
  const invTemplateNorm = 1 / Math.sqrt(templateNorm2 + 1e-6);
  const edgeOffsets = new Int32Array(edgeIndices.length);
  for (let k = 0; k < edgeIndices.length; k += 1) {
    const index = edgeIndices[k];
    const ty = Math.floor(index / slideWidth);
    const tx = index - ty * slideWidth;
    edgeOffsets[k] = ty * bgWidth + tx;
  }
  let bestScore = -Infinity;
  let bestX = 0;

  for (let y = 0; y <= maxY; y += 1) {
    for (let x = 0; x <= maxX; x += 1) {
      let dot = 0;
      const base = y * bgWidth + x;
      for (let k = 0; k < edgeOffsets.length; k += 1) {
        dot += edgeWeights[k] * bg[base + edgeOffsets[k]];
      }
      const x1 = x;
      const y1 = y;
      const x2 = x + slideWidth;
      const y2 = y + slideHeight;
      const areaNorm2 =
        integral[y2 * rowSize + x2] -
        integral[y1 * rowSize + x2] -
        integral[y2 * rowSize + x1] +
        integral[y1 * rowSize + x1];
      const score = dot * invTemplateNorm / Math.sqrt(areaNorm2 + 1e-6);
      if (score > bestScore) {
        bestScore = score;
        bestX = x;
      }
    }
  }

  return { bestX, confidence: bestScore };
}
