import sharp from 'sharp';
import type { Locator, Page } from 'playwright';

export interface TrackPoint {
  x: number;
  y: number;
  t: number;
}

export interface SliderOffsetInput {
  /** 滑块图片顶部相对背景图顶部的偏移（页面 CSS 像素） */
  slideTop: number;
  /** 滑块图片左侧相对背景图左侧的初始偏移（页面 CSS 像素） */
  slideLeft: number;
  /** 背景图在页面中的显示宽度（CSS 像素） */
  backgroundDisplayWidth: number;
  /** 背景图在页面中的显示高度（CSS 像素） */
  backgroundDisplayHeight: number;
  /** 滑块图在页面中的显示宽度（CSS 像素） */
  slideDisplayWidth: number;
  /** 滑块图在页面中的显示高度（CSS 像素） */
  slideDisplayHeight: number;
}

export interface SliderMatchResult {
  /** 需要拖动的水平距离（页面 CSS 像素） */
  offset: number;
  /** 缺口在背景原图中的左边缘像素位置 */
  bestX: number;
  /** 缺口在背景原图中的顶部像素位置 */
  bestY: number;
  /** 归一化置信度（0~1） */
  confidence: number;
  /** 次优候选位置与置信度，用于判断干扰缺口是否接近 */
  runnerUpX: number;
  runnerUpY: number;
  runnerUpConfidence: number;
  /** 最佳候选与次优候选的置信度差值 */
  margin: number;
  backgroundWidth: number;
  backgroundHeight: number;
  templateWidth: number;
  templateHeight: number;
  method: 'alpha-shape' | 'edge-fallback';
}

/** 低于该置信度时不应自动拖动，保留给手动操作 */
export const MIN_CAPTCHA_CONFIDENCE = 0.45;
/** 最佳与次优候选差距过小时说明存在相似干扰缺口，也不应盲目拖动 */
export const MIN_CAPTCHA_MARGIN = 0.06;

const EDGE_THRESHOLD = 40;
const MAX_SHAPE_SAMPLES = 3800;
const MAX_RING_SAMPLES = 1600;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function sampleIndices(indices: number[], maxSamples: number): number[] {
  if (indices.length <= maxSamples) return indices;
  const stride = Math.ceil(indices.length / maxSamples);
  const sampled: number[] = [];
  for (let i = 0; i < indices.length; i += stride) sampled.push(indices[i]);
  return sampled;
}

/**
 * 滑块验证码识别与拖动。
 *
 * 当前字节/掘金滑块验证码的滑块图是带透明通道的随机形状 PNG，背景缺口是形状阴影。
 * 识别时先把滑块图按页面实际显示比例缩放到背景原图尺寸，再用 alpha 轮廓匹配缺口：
 * 形状内部应明显比周围环形区域更暗。相比此前固定 CSS 尺寸的 Sobel 边缘匹配，
 * 这样可以正确处理背景图/滑块图缩放比例不一致、缺口阴影和旋转干扰缺口。
 */
export class CaptchaSlider {
  async getSliderOffsetFromBuffers(
    backgroundImage: Buffer,
    slideImage: Buffer,
    input: SliderOffsetInput,
  ): Promise<SliderMatchResult> {
    const displayBgWidth = Number(input.backgroundDisplayWidth) || 340;
    const displayBgHeight = Number(input.backgroundDisplayHeight) || 212;
    const displaySlideWidth = Number(input.slideDisplayWidth) || 67.75;
    const displaySlideHeight = Number(input.slideDisplayHeight) || 67.75;
    const slideLeft = Number.isFinite(input.slideLeft) ? input.slideLeft : 0;
    const slideTop = Number.isFinite(input.slideTop) ? input.slideTop : 0;

    const bgMeta = await sharp(backgroundImage).metadata();
    const bgWidth = bgMeta.width ?? 0;
    const bgHeight = bgMeta.height ?? 0;
    if (!bgWidth || !bgHeight) {
      throw new Error('无法获取验证码背景图尺寸');
    }

    const bgRaw = await sharp(backgroundImage)
      .flatten({ background: '#000000' })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const bgGray = bgRaw.data;
    const width = bgRaw.info.width;
    const height = bgRaw.info.height;

    // 背景原图 -> 页面显示尺寸的比例；滑块图也按同一比例换算到背景原图坐标
    const bgScaleX = width / displayBgWidth;
    const bgScaleY = height / displayBgHeight;
    const targetWidth = clamp(
      Math.round(displaySlideWidth * bgScaleX),
      8,
      Math.max(8, width - 1),
    );
    const targetHeight = clamp(
      Math.round(displaySlideHeight * bgScaleY),
      8,
      Math.max(8, height - 1),
    );

    const slideOrig = await sharp(slideImage).ensureAlpha().raw().toBuffer({
      resolveWithObject: true,
    });
    let opaque = 0;
    let transparent = 0;
    const totalPixels = slideOrig.info.width * slideOrig.info.height;
    for (let i = 3; i < slideOrig.data.length; i += 4) {
      const alpha = slideOrig.data[i];
      if (alpha >= 128) opaque += 1;
      else if (alpha <= 32) transparent += 1;
    }
    const hasShapeAlpha =
      opaque > totalPixels * 0.02 && transparent > totalPixels * 0.02;

    const resizedSlide = await sharp(slideImage)
      .ensureAlpha()
      .resize(targetWidth, targetHeight, { fit: 'fill' })
      .raw()
      .toBuffer({ resolveWithObject: true });

    const topRaw = slideTop * bgScaleY;
    const searchY = Math.max(8, Math.round(targetHeight * 0.08));
    const minY = clamp(Math.floor(topRaw) - searchY, 0, Math.max(0, height - targetHeight));
    const maxY = clamp(
      Math.ceil(topRaw) + searchY,
      0,
      Math.max(0, height - targetHeight),
    );

    let bestX = 0;
    let bestY = Math.max(0, Math.round(topRaw));
    let confidence = 0;
    let runnerUpX = 0;
    let runnerUpY = 0;
    let runnerUpConfidence = 0;
    let method: SliderMatchResult['method'] = 'alpha-shape';

    if (hasShapeAlpha) {
      const shape = buildShapeMatch(resizedSlide.data, targetWidth, targetHeight);
      const result = matchShapeOnBackground(
        bgGray,
        width,
        height,
        targetWidth,
        targetHeight,
        shape,
        minY,
        maxY,
      );
      bestX = result.bestX;
      bestY = result.bestY;
      confidence = result.confidence;
      runnerUpX = result.runnerUpX;
      runnerUpY = result.runnerUpY;
      runnerUpConfidence = result.runnerUpConfidence;
    } else {
      method = 'edge-fallback';
      const full = await sharp(backgroundImage)
        .flatten({ background: '#000000' })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const bgEdges = sobelEdges(full.data, width, height);
      const slideGray = await sharp(slideImage)
        .flatten({ background: '#000000' })
        .greyscale()
        .resize(targetWidth, targetHeight, { fit: 'fill' })
        .raw()
        .toBuffer({ resolveWithObject: true });
      const slideEdges = sobelEdges(slideGray.data, targetWidth, targetHeight);
      const result = matchEdges(
        bgEdges,
        width,
        height,
        slideEdges,
        targetWidth,
        targetHeight,
        minY,
        maxY,
      );
      bestX = result.bestX;
      bestY = result.bestY;
      confidence = result.confidence;
      runnerUpX = result.runnerUpX;
      runnerUpY = result.runnerUpY;
      runnerUpConfidence = result.runnerUpConfidence;
    }

    const cssPerBgPixel = displayBgWidth / width;
    const targetLeftCss = bestX * cssPerBgPixel;
    const rawOffset = targetLeftCss - slideLeft;
    const maxTravel = displayBgWidth - displaySlideWidth - slideLeft;
    if (!Number.isFinite(rawOffset) || rawOffset <= 1) {
      throw new Error(
        `识别出的滑块位置无效（offset=${rawOffset.toFixed(1)}px，目标x=${bestX}）`,
      );
    }
    if (rawOffset > displayBgWidth + 5) {
      throw new Error(
        `识别出的滑块距离超出范围（offset=${rawOffset.toFixed(1)}px，最大约${maxTravel.toFixed(1)}px）`,
      );
    }

    return {
      offset: Math.max(1, Math.min(Math.round(rawOffset), Math.round(maxTravel))),
      bestX,
      bestY,
      confidence,
      runnerUpX,
      runnerUpY,
      runnerUpConfidence,
      margin: confidence - runnerUpConfidence,
      backgroundWidth: width,
      backgroundHeight: height,
      templateWidth: targetWidth,
      templateHeight: targetHeight,
      method,
    };
  }

  /**
   * 生成模拟人类的滑块拖动轨迹：
   * - 按住后先短暂反应，再连续加速、减速，而不是一次性跳到终点；
   * - 采样间隔 12~26ms 且随机抖动，轨迹中带有轻微纵向漂移和微小回退；
   * - 中途只有 35~90ms 的短暂停顿，不会出现长时间死停；
   * - 多数情况下会轻微超过目标 1~4px，停顿后缓慢回拉到缺口；
   * - 到达后保持按住并轻微抖动，再松手提交。
   * 总时长约 1.4~3.2 秒，随拖动距离变化。
   */
  generateHumanTrack(distance: number): TrackPoint[] {
    const target = Math.max(1, Math.round(distance));
    const track: TrackPoint[] = [];
    const round1 = (value: number) => Math.round(value * 10) / 10;
    const duration = Math.round(
      clamp(900 + target * 5 + Math.random() * 500, 1400, 3200),
    );
    const overshoot =
      Math.random() < 0.7
        ? 1 + Math.random() * Math.min(4, Math.max(1.5, target * 0.02))
        : 0;
    const peak = target + overshoot;
    const mainDuration = Math.round(duration * (overshoot > 0 ? 0.78 : 1));
    const yPhase = Math.random() * Math.PI * 2;
    const yAmp = 0.7 + Math.random() * 1.3;
    const yDrift = (Math.random() * 2 - 1) * 1.6;
    const noisePhase = Math.random() * Math.PI * 2;

    // 1~2 次很短的微停顿，模拟手指/鼠标中途的轻微迟滞
    const pauses: Array<{ at: number; duration: number }> = [];
    if (Math.random() < 0.65) {
      pauses.push({ at: 0.18 + Math.random() * 0.58, duration: 35 + Math.random() * 90 });
      if (Math.random() < 0.3) {
        pauses.push({ at: 0.25 + Math.random() * 0.5, duration: 30 + Math.random() * 70 });
      }
    }
    pauses.sort((a, b) => a.at - b.at);

    const ease = (s: number) => {
      // 峰值速度出现在行程约 45% 处，起步和收尾都自然减速
      const u = Math.pow(clamp(s, 0, 1), 0.88);
      return u * u * (3 - 2 * u);
    };

    let t = 0;
    let lastX = 0;
    let pauseIndex = 0;
    let pauseRemaining = 0;

    while (t < mainDuration) {
      const dt = 12 + Math.random() * 14;
      t = Math.min(mainDuration, t + dt);
      const s = t / mainDuration;
      if (
        pauseIndex < pauses.length &&
        s >= pauses[pauseIndex].at &&
        pauseRemaining <= 0
      ) {
        pauseRemaining = pauses[pauseIndex].duration;
        pauseIndex += 1;
      }
      if (pauseRemaining > 0) {
        pauseRemaining -= dt;
        const x = clamp(lastX + (Math.random() * 2 - 1) * 0.25, 0, peak);
        const y =
          Math.sin(s * Math.PI * 1.5 + yPhase) * yAmp +
          yDrift * s +
          (Math.random() * 2 - 1) * 0.35;
        track.push({ x: round1(x), y: round1(y), t: Math.round(t) });
        lastX = x;
        continue;
      }

      const eased = ease(s);
      const smoothNoise =
        Math.sin(s * Math.PI * 3 + noisePhase) * 0.55 +
        (Math.random() * 2 - 1) * 0.3;
      let x = peak * eased + smoothNoise * (s < 0.08 || s > 0.92 ? 0.35 : 1);
      x = clamp(x, 0, peak);
      if (s >= 1) x = peak;
      // 允许极小的回退，但不允许明显倒退
      if (x < lastX - 0.6) x = lastX - 0.6;
      const y =
        Math.sin(s * Math.PI * 1.5 + yPhase) * yAmp +
        yDrift * s +
        (Math.random() * 2 - 1) * 0.35;
      track.push({ x: round1(x), y: round1(y), t: Math.round(t) });
      lastX = x;
    }

    if (track.length === 0 || track[track.length - 1].x < peak - 0.2) {
      t += 18 + Math.random() * 14;
      track.push({
        x: round1(peak),
        y: round1((Math.random() * 2 - 1) * 0.4),
        t: Math.round(t),
      });
    }

    if (overshoot > 0) {
      // 超过目标后短暂停住，再缓慢回拉
      const hold = 60 + Math.random() * 110;
      const holdSteps = Math.max(2, Math.round(hold / 22));
      for (let i = 1; i <= holdSteps; i += 1) {
        t += hold / holdSteps;
        track.push({
          x: round1(peak + (Math.random() * 2 - 1) * 0.35),
          y: round1((Math.random() * 2 - 1) * 0.5),
          t: Math.round(t),
        });
      }
      const corrSteps = 5 + Math.floor(Math.random() * 5);
      const corrDuration = 130 + Math.random() * 180;
      for (let i = 1; i <= corrSteps; i += 1) {
        const p = i / corrSteps;
        const eased = 1 - Math.pow(1 - p, 2);
        t += corrDuration / corrSteps;
        track.push({
          x: round1(peak + (target - peak) * eased),
          y: round1((Math.random() * 2 - 1) * 0.45),
          t: Math.round(t),
        });
      }
      if (Math.random() < 0.45) {
        t += 35 + Math.random() * 55;
        track.push({
          x: round1(target - 0.6),
          y: round1((Math.random() * 2 - 1) * 0.3),
          t: Math.round(t),
        });
        t += 45 + Math.random() * 65;
        track.push({ x: target, y: 0, t: Math.round(t) });
      }
    }

    // 到达目标后保持按住并轻微抖动，再松手
    const finalHold = 120 + Math.random() * 180;
    const finalSteps = 2 + Math.floor(Math.random() * 3);
    for (let i = 1; i <= finalSteps; i += 1) {
      t += finalHold / finalSteps;
      track.push({
        x:
          i === finalSteps
            ? target
            : round1(target + (Math.random() * 2 - 1) * 0.3),
        y: i === finalSteps ? 0 : round1((Math.random() * 2 - 1) * 0.35),
        t: Math.round(t),
      });
    }
    return track;
  }

  /** 按轨迹拖动验证码滑块（应传入底部拖动按钮，而不是图片） */
  async dragSliderWithTrack(
    page: Page,
    handle: Locator,
    track: TrackPoint[],
  ): Promise<void> {
    if (!Array.isArray(track) || track.length === 0) {
      throw new Error('拖动轨迹为空');
    }
    await handle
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
    const box = await handle.boundingBox();
    if (!box) throw new Error('未找到滑块拖动手柄位置');
    const startX = box.x + box.width / 2;
    const startY = box.y + box.height / 2;

    // 先在验证码区域附近移动几下指针，让风控 SDK 收到连续的 mousemove
    for (let i = 0; i < 2 + Math.floor(Math.random() * 2); i += 1) {
      await page.mouse.move(
        startX - 40 - Math.random() * 60,
        startY - 30 - Math.random() * 40,
        { steps: 4 + Math.floor(Math.random() * 6) },
      );
      await page.waitForTimeout(90 + Math.round(Math.random() * 160));
    }

    // 再把指针从附近自然移动到滑块按钮，而不是瞬移
    const approachX = startX - (18 + Math.random() * 28);
    const approachY = startY - (8 + Math.random() * 16);
    await page.mouse.move(approachX, approachY);
    await page.waitForTimeout(120 + Math.round(Math.random() * 160));
    await page.mouse.move(startX, startY, {
      steps: 6 + Math.floor(Math.random() * 5),
    });
    await page.waitForTimeout(100 + Math.round(Math.random() * 140));
    // 按下前轻微抖动一下，模拟真实指针定位
    await page.mouse.move(
      startX + (Math.random() * 2 - 1) * 0.8,
      startY + (Math.random() * 2 - 1) * 0.6,
    );
    await page.waitForTimeout(60 + Math.round(Math.random() * 90));
    await page.mouse.down();
    try {
      // 按下后先短暂反应再开始拖动
      await page.waitForTimeout(140 + Math.round(Math.random() * 180));
      const dragStart = Date.now();
      let index = 0;
      while (index < track.length) {
        const due = track[index].t;
        const elapsed = Date.now() - dragStart;
        if (elapsed < due) {
          await page.waitForTimeout(Math.min(due - elapsed, 120));
          continue;
        }
        // 按真实时间推进：如果页面渲染较慢，就跳到当前时刻应到达的位置，
        // 避免整段拖动被拉长成十几秒的卡顿轨迹
        let pick = index;
        const now = Date.now() - dragStart;
        while (pick + 1 < track.length && track[pick + 1].t <= now) {
          pick += 1;
        }
        const point = track[pick];
        await page.mouse.move(startX + point.x, startY + point.y, { steps: 1 });
        index = pick + 1;
      }
      // 到达终点后再按住一小会儿才松手
      await page.waitForTimeout(80 + Math.round(Math.random() * 100));
    } finally {
      await page.mouse.up().catch(() => undefined);
    }
  }
}

interface ShapeTemplate {
  shapeOffsets: Int32Array;
  ringOffsets: Int32Array;
}

function buildShapeMatch(
  rgba: Buffer,
  width: number,
  height: number,
): ShapeTemplate {
  const mask = new Uint8Array(width * height);
  const shapeIndices: number[] = [];
  for (let i = 0; i < width * height; i += 1) {
    const alpha = rgba[i * 4 + 3];
    if (alpha >= 128) {
      mask[i] = 1;
      shapeIndices.push(i);
    }
  }

  const ringIndices: number[] = [];
  const radius = 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (mask[i]) continue;
      if (rgba[i * 4 + 3] > 32) continue;
      let near = false;
      for (let dy = -radius; dy <= radius && !near; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -radius; dx <= radius; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          if (mask[yy * width + xx]) {
            near = true;
            break;
          }
        }
      }
      if (near) ringIndices.push(i);
    }
  }

  if (shapeIndices.length === 0) {
    throw new Error('滑块图片没有不透明形状区域');
  }
  // 理论上环形区域应该存在；极端情况下用形状外扩范围附近像素兜底
  const finalRing =
    ringIndices.length > 0
      ? ringIndices
      : shapeIndices.slice(0, Math.min(shapeIndices.length, MAX_RING_SAMPLES));

  return {
    shapeOffsets: toSampleOffsets(
      sampleIndices(shapeIndices, MAX_SHAPE_SAMPLES),
      width,
    ),
    ringOffsets: toSampleOffsets(
      sampleIndices(finalRing, MAX_RING_SAMPLES),
      width,
    ),
  };
}

function toSampleOffsets(indices: number[], width: number): Int32Array {
  const offsets = new Int32Array(indices.length);
  for (let i = 0; i < indices.length; i += 1) {
    const index = indices[i];
    const y = Math.floor(index / width);
    const x = index - y * width;
    offsets[i] = y * width + x;
  }
  return offsets;
}

function matchShapeOnBackground(
  bg: Buffer,
  bgWidth: number,
  bgHeight: number,
  templateWidth: number,
  templateHeight: number,
  shape: ShapeTemplate,
  minY: number,
  maxY: number,
): {
  bestX: number;
  bestY: number;
  confidence: number;
  runnerUpX: number;
  runnerUpY: number;
  runnerUpConfidence: number;
} {
  // 把模板偏移从 templateWidth 行跨度转换为 bgWidth 行跨度
  const shapeOffsets = new Int32Array(shape.shapeOffsets.length);
  for (let k = 0; k < shape.shapeOffsets.length; k += 1) {
    const offset = shape.shapeOffsets[k];
    const ty = Math.floor(offset / templateWidth);
    const tx = offset - ty * templateWidth;
    shapeOffsets[k] = ty * bgWidth + tx;
  }
  const ringOffsets = new Int32Array(shape.ringOffsets.length);
  for (let k = 0; k < shape.ringOffsets.length; k += 1) {
    const offset = shape.ringOffsets[k];
    const ty = Math.floor(offset / templateWidth);
    const tx = offset - ty * templateWidth;
    ringOffsets[k] = ty * bgWidth + tx;
  }

  const maxX = bgWidth - templateWidth;
  const bestByX = new Float64Array(maxX + 1);
  const bestYByX = new Int32Array(maxX + 1);
  bestByX.fill(-1);

  for (let y = minY; y <= maxY; y += 1) {
    const rowBase = y * bgWidth;
    for (let x = 0; x <= maxX; x += 1) {
      const base = rowBase + x;
      let inSum = 0;
      let darkCount = 0;
      for (let k = 0; k < shapeOffsets.length; k += 1) {
        const value = bg[base + shapeOffsets[k]];
        inSum += value;
        if (value < 100) darkCount += 1;
      }
      let outSum = 0;
      for (let k = 0; k < ringOffsets.length; k += 1) {
        outSum += bg[base + ringOffsets[k]];
      }
      const inMean = inSum / shapeOffsets.length;
      const outMean = outSum / ringOffsets.length;
      const contrast = (outMean - inMean) / 255;
      const relative = (outMean - inMean) / Math.max(outMean, 32);
      const darkRatio = darkCount / shapeOffsets.length;
      // 三个指标组合：缺口内部明显更暗、相对周围更暗、形状内部暗像素占比高。
      // 不做过早饱和截断，避免干扰缺口也拿到接近 1 的分数。
      const contrastNorm = clamp(contrast / 0.35, 0, 1);
      const relativeNorm = clamp(relative / 0.7, 0, 1);
      const score =
        0.55 * contrastNorm + 0.25 * relativeNorm + 0.2 * darkRatio;
      if (score > bestByX[x]) {
        bestByX[x] = score;
        bestYByX[x] = y;
      }
    }
  }

  let bestX = 0;
  let bestY = minY;
  let bestScore = -Infinity;
  for (let x = 0; x <= maxX; x += 1) {
    if (bestByX[x] > bestScore) {
      bestScore = bestByX[x];
      bestX = x;
      bestY = bestYByX[x];
    }
  }

  // 次优候选：排除最佳位置附近的邻域（同一缺口），用于确认是否存在近似干扰缺口
  const exclusion = Math.max(8, Math.round(templateWidth * 0.12));
  let runnerUpX = 0;
  let runnerUpY = minY;
  let runnerUpConfidence = 0;
  for (let x = 0; x <= maxX; x += 1) {
    if (Math.abs(x - bestX) <= exclusion) continue;
    if (bestByX[x] > runnerUpConfidence) {
      runnerUpConfidence = bestByX[x];
      runnerUpX = x;
      runnerUpY = bestYByX[x];
    }
  }

  return {
    bestX,
    bestY,
    confidence: Math.max(0, Math.min(1, bestScore)),
    runnerUpX,
    runnerUpY,
    runnerUpConfidence,
  };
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
      if (magnitude >= EDGE_THRESHOLD) {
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
  minY: number,
  maxY: number,
): {
  bestX: number;
  bestY: number;
  confidence: number;
  runnerUpX: number;
  runnerUpY: number;
  runnerUpConfidence: number;
} {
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
  const useAllPixels = edgeIndices.length < 16;
  if (useAllPixels) {
    templateNorm2 = 0;
    edgeIndices.length = 0;
    edgeWeights.length = 0;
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
  const invTemplateNorm = 1 / Math.sqrt(templateNorm2 + 1e-6);
  const edgeOffsets = new Int32Array(edgeIndices.length);
  for (let k = 0; k < edgeIndices.length; k += 1) {
    const index = edgeIndices[k];
    const ty = Math.floor(index / slideWidth);
    const tx = index - ty * slideWidth;
    edgeOffsets[k] = ty * bgWidth + tx;
  }
  const bestByX = new Float64Array(Math.max(0, maxX) + 1);
  const bestYByX = new Int32Array(Math.max(0, maxX) + 1);
  bestByX.fill(-Infinity);
  let bestScore = -Infinity;
  let bestX = 0;
  let bestY = minY;

  for (let y = Math.max(0, minY); y <= Math.min(maxY, bgHeight - slideHeight); y += 1) {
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
      if (score > bestByX[x]) {
        bestByX[x] = score;
        bestYByX[x] = y;
      }
      if (score > bestScore) {
        bestScore = score;
        bestX = x;
        bestY = y;
      }
    }
  }

  const exclusion = Math.max(8, Math.round(slideWidth * 0.12));
  let runnerUpX = 0;
  let runnerUpY = minY;
  let runnerUpConfidence = 0;
  for (let x = 0; x <= maxX; x += 1) {
    if (Math.abs(x - bestX) <= exclusion) continue;
    const normalized = clamp(bestByX[x], 0, 1);
    if (normalized > runnerUpConfidence) {
      runnerUpConfidence = normalized;
      runnerUpX = x;
      runnerUpY = bestYByX[x];
    }
  }

  return {
    bestX,
    bestY,
    confidence: clamp(bestScore, 0, 1),
    runnerUpX,
    runnerUpY,
    runnerUpConfidence,
  };
}
