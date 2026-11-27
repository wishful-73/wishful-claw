//! 截图参照网格 —— `lib/screenshot-grid.ts` 的 Rust 版。
//!
//! **为什么自己画像素**：为了几条线和几个刻度去开一个离屏窗口走 canvas，要处理 GPU、
//! DPI 和 `capturePage()` 的尺寸语义，crash 面完全不同。这里只做一件事：把该变灰的
//! 字节改成灰。
//!
//! 与 TS 版的差别只有一处：那边拿到的位图在 Windows 上是 BGRA、别处是 RGBA，所以按
//! 「三通道同权」混合来规避通道序问题；这边永远是 RGBA，直接按位置混就行。

/// 网格灰度值 —— 落在深底和浅底之间，两边都能看出来。
const GRID_GRAY: u8 = 128;
/// 网格间距（像素）。
const DEFAULT_STEP: i32 = 200;
/// 线与背景的混合比例。越大越显眼、越挡内容。
const DEFAULT_LINE_ALPHA: f64 = 0.45;
/// 刻度数字的放大倍数（点阵 5×7 ⇒ 实际 10×14 像素）。
const DEFAULT_LABEL_SCALE: i32 = 2;

const GLYPH_WIDTH: i32 = 5;
const GLYPH_HEIGHT: i32 = 7;
const GLYPH_GAP: i32 = 1;

/// 5×7 点阵数字。每行 5 位，`1` 点亮。
const DIGIT_GLYPHS: [&[&str; 7]; 10] = [
    &["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
    &["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    &["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    &["11111", "00010", "00100", "00010", "00001", "10001", "01110"],
    &["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    &["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
    &["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
    &["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    &["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    &["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
];

/// 在 RGBA 像素上画网格 + 刻度。
///
/// 尺寸非法或缓冲区比 `width*height*4` 小时**原样返回**（什么都不画）：画不上网格是
/// 遗憾，把图弄坏是事故。
pub fn paint(pixels: &mut [u8], width: i32, height: i32) {
    if width <= 0 || height <= 0 {
        return;
    }
    if pixels.len() < (width as usize) * (height as usize) * 4 {
        return;
    }

    let step = DEFAULT_STEP;
    let scale = DEFAULT_LABEL_SCALE;

    let mut x = step;
    while x < width {
        blend_vertical_line(pixels, width, height, x, DEFAULT_LINE_ALPHA);
        x += step;
    }
    let mut y = step;
    while y < height {
        blend_horizontal_line(pixels, width, y, DEFAULT_LINE_ALPHA);
        y += step;
    }

    // 刻度：竖线标 x 值（顶部）、横线标 y 值（左侧），标在线右下侧，避免压到线上。
    let mut x = step;
    while x < width {
        draw_label(pixels, width, height, &x.to_string(), x + 2, 2, scale);
        x += step;
    }
    let mut y = step;
    while y < height {
        draw_label(pixels, width, height, &y.to_string(), 2, y + 2, scale);
        y += step;
    }
}

/// 一列像素向灰度混合。只改 RGB，alpha 原样 —— 截图本身不透明，真遇到带 alpha 的图
/// 也不该由网格决定透明度。
fn blend_vertical_line(pixels: &mut [u8], width: i32, height: i32, x: i32, alpha: f64) {
    if x < 0 || x >= width {
        return;
    }
    for y in 0..height {
        blend_pixel(pixels, ((y * width + x) * 4) as usize, alpha);
    }
}

fn blend_horizontal_line(pixels: &mut [u8], width: i32, y: i32, alpha: f64) {
    let row_start = (y * width * 4) as usize;
    for x in 0..width {
        blend_pixel(pixels, row_start + (x * 4) as usize, alpha);
    }
}

fn blend_pixel(pixels: &mut [u8], offset: usize, alpha: f64) {
    for channel in 0..3 {
        let current = pixels[offset + channel] as f64;
        pixels[offset + channel] = (current * (1.0 - alpha) + GRID_GRAY as f64 * alpha).round() as u8;
    }
}

/// 画一串数字。先铺一层深色底再写亮字 —— 亮背景上的白字等于没画。出界部分剪掉。
fn draw_label(
    pixels: &mut [u8],
    width: i32,
    height: i32,
    text: &str,
    left: i32,
    top: i32,
    scale: i32,
) {
    let text_width = (text.chars().count() as i32) * (GLYPH_WIDTH + GLYPH_GAP) * scale;
    let text_height = GLYPH_HEIGHT * scale;

    fill_rect(
        pixels,
        width,
        height,
        left - scale,
        top - scale,
        text_width + scale * 2,
        text_height + scale * 2,
        0.6,
        0,
    );

    for (index, ch) in text.chars().enumerate() {
        let Some(digit) = ch.to_digit(10) else { continue };
        let glyph = DIGIT_GLYPHS[digit as usize];
        let origin_x = left + (index as i32) * (GLYPH_WIDTH + GLYPH_GAP) * scale;
        for (row, line) in glyph.iter().enumerate() {
            for (column, cell) in line.as_bytes().iter().enumerate() {
                if *cell != b'1' {
                    continue;
                }
                fill_rect(
                    pixels,
                    width,
                    height,
                    origin_x + (column as i32) * scale,
                    top + (row as i32) * scale,
                    scale,
                    scale,
                    1.0,
                    235,
                );
            }
        }
    }
}

/// 铺一块纯色或混合色。`alpha` 是混合强度，`value` 是目标灰度。
fn fill_rect(
    pixels: &mut [u8],
    width: i32,
    height: i32,
    left: i32,
    top: i32,
    rect_width: i32,
    rect_height: i32,
    alpha: f64,
    value: u8,
) {
    let start_x = left.max(0);
    let end_x = (left + rect_width).min(width);
    let start_y = top.max(0);
    let end_y = (top + rect_height).min(height);
    for y in start_y..end_y {
        let row_start = (y * width * 4) as usize;
        for x in start_x..end_x {
            let offset = row_start + (x * 4) as usize;
            for channel in 0..3 {
                let current = pixels[offset + channel] as f64;
                pixels[offset + channel] =
                    (current * (1.0 - alpha) + value as f64 * alpha).round() as u8;
            }
        }
    }
}
