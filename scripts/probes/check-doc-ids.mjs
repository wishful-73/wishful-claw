import fs from 'node:fs'

const corpus = [
  'docs/PROGRESS.md',
  'docs/progress/w3-iter-1.md',
  'docs/progress/w3-iter-2.md',
]
  .map((f) => fs.readFileSync(f, 'utf8'))
  .join('\n')

const ids = [
  'T-016', 'T-037', 'T-060', 'T-067', 'T-069', 'T-070', 'T-076', 'T-077',
  'T-081', 'T-082', 'T-084', 'T-085', 'T-086', 'T-087', 'T-097', 'T-102',
  'T-052', 'T-031', 'T-033', 'T-040', 'T-041', 'T-042', 'T-045', 'T-046',
  'T-049', 'T-089', 'T-092', 'T-093', 'T-094', 'T-103', 'T-036', 'T-068',
  'T-072', 'T-073', 'T-030', 'T-091', 'T-090',
]

const missing = ids.filter((x) => !corpus.includes(x))
console.log('核对', ids.length, '个编号；缺失：', missing.length ? missing.join(' ') : '无')
