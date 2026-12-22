/*
 * T-674：设置页「额外可重试 HTTP 状态码」单行文本 ⇄ number[] 转换。
 *
 * 500-599 固定始终重试，设置页只读展示，不进入本输入框；输入框只接受 100-499。
 * 语法：英文逗号分隔，支持区间 a-b（如 429、408-430）。解析宽容：允许空格与中文逗号；
 * 空输入 ⇒ 空数组（= 不追加额外状态码）；任一片段非法则整条拒绝（返回 null），
 * 由调用方保留草稿并提示，不落盘。显示时把连续整数压缩成 a-b。
 */
import {
  MAX_EDITABLE_REQUEST_RETRYABLE_STATUS_CODE,
  MIN_REQUEST_RETRYABLE_STATUS_CODE
} from '@renderer/stores/settings-store-types'

function formatStatusCodes(codes: readonly number[]): string {
  const sorted = Array.from(new Set(codes)).sort((a, b) => a - b)
  const parts: string[] = []
  let index = 0
  while (index < sorted.length) {
    const start = sorted[index]!
    let end = start
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) {
      index++
      end = sorted[index]!
    }
    parts.push(start === end ? `${start}` : `${start}-${end}`)
    index++
  }
  return parts.join(',')
}

/** 只取 500 以下的额外状态码，压缩成可读文本（连续区间写成 a-b）。 */
export function formatEditableRetryableStatusCodes(codes: readonly number[]): string {
  return formatStatusCodes(
    codes.filter(
      (code) =>
        code >= MIN_REQUEST_RETRYABLE_STATUS_CODE &&
        code <= MAX_EDITABLE_REQUEST_RETRYABLE_STATUS_CODE
    )
  )
}

/**
 * 解析文本为去重升序的额外状态码清单（空输入 → []）。
 * 只接受 100-499（500-599 固定始终重试，不由此处配置）；
 * 返回 null 表示存在非法片段（非数字、越界、区间倒置等），调用方不得保存。
 */
export function parseEditableRetryableStatusCodesText(text: string): number[] | null {
  const normalized = text
    .replace(/，/g, ',')
    .replace(/\s*-\s*/g, '-')
    .trim()
  if (!normalized) return []
  const codes = new Set<number>()
  for (const part of normalized.split(/[,\s]+/)) {
    if (!part) continue
    const match = /^(\d+)(?:-(\d+))?$/.exec(part)
    if (!match) return null
    const start = Number(match[1])
    const end = match[2] === undefined ? start : Number(match[2])
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < MIN_REQUEST_RETRYABLE_STATUS_CODE ||
      end > MAX_EDITABLE_REQUEST_RETRYABLE_STATUS_CODE ||
      start > end
    ) {
      return null
    }
    for (let code = start; code <= end; code++) codes.add(code)
  }
  return Array.from(codes).sort((a, b) => a - b)
}
