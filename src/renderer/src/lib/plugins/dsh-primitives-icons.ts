/**
 * T-394 刀 G：dsh 图标名 → 我们的图标（`lucide-react`）。
 *
 * ## 为什么是「解析」而不是一张几百行的映射表
 *
 * dsh 的图标是**生成的命名**：`Icon` + PascalCase 语义 + `Outline` + 尺寸（`Regular`/`Medium`/`Small`）。
 * 例如 `IconSettingsOutlineMedium`、`IconPlayOutlineRegular`、`IconChevronDownOutlineMedium`。
 * 一个个列出来既列不全（几百个），也会在 dsh 加一个图标后立刻失真。
 *
 * 所以只做两件事：
 * 1. 剥壳 —— 去掉 `Icon` 前缀和 `Outline…` 后缀，得到语义名（`Settings` / `ChevronDown`）；
 * 2. 归一 —— 小写化、去 `-` 与数字后查表。表里没有就返回 `undefined`，
 *    由 `createDshPrimitives` 的占位层兜住（并记一行日志）。
 *
 * ## 为什么不全用 lucide
 *
 * lucide 的图标集和 dsh 不是一一对应（`Loading` / `StateDot` 这类根本没有），
 * 硬凑出来的图形比空着更容易误导人。表里只放**语义确实对得上**的那些。
 */

import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleHelp,
  Clipboard,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Filter,
  Folder,
  Globe,
  Info,
  Link,
  List,
  Loader2,
  Lock,
  Maximize2,
  Menu as MenuIcon,
  MoreHorizontal,
  Pause,
  Pencil,
  Pin,
  Play,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  Search,
  Settings,
  Square,
  Store,
  Tag,
  Terminal,
  Trash2,
  TriangleAlert,
  Upload,
  User,
  Wrench,
  X,
  Zap
} from 'lucide-react'
import type { ComponentType } from 'react'

/** lucide 图标组件的宽松签名（它们接受 size / className / strokeWidth）。 */
export type DshIconComponent = ComponentType<{
  size?: number | string
  className?: string
  color?: string
  strokeWidth?: number
  [key: string]: unknown
}>

/** 归一化的语义名 → lucide 图标。键一律小写、无分隔符。 */
const ICON_TABLE: Record<string, DshIconComponent> = {
  play: Play,
  pause: Pause,
  stop: Square,
  square: Square,
  plus: Plus,
  minus: ArrowDown,
  close: X,
  x: X,
  check: Check,
  settings: Settings,
  config: Settings,
  refresh: RefreshCw,
  reload: RefreshCw,
  rotate: RotateCw,
  retry: RefreshCw,
  loading: Loader2,
  spinner: Loader2,
  search: Search,
  filter: Filter,
  list: List,
  menu: MenuIcon,
  more: MoreHorizontal,
  morehorizontal: MoreHorizontal,
  trash: Trash2,
  delete: Trash2,
  edit: Pencil,
  pencil: Pencil,
  copy: Copy,
  clipboard: Clipboard,
  download: Download,
  upload: Upload,
  link: Link,
  externallink: ExternalLink,
  file: FileText,
  filetext: FileText,
  folder: Folder,
  directory: Folder,
  terminal: Terminal,
  command: Terminal,
  tool: Wrench,
  wrench: Wrench,
  plugin: Zap,
  extension: Zap,
  zap: Zap,
  store: Store,
  market: Store,
  tag: Tag,
  label: Tag,
  lock: Lock,
  unlock: Lock,
  eye: Eye,
  hide: Eye,
  pin: Pin,
  user: User,
  account: User,
  globe: Globe,
  web: Globe,
  world: Globe,
  info: Info,
  help: CircleHelp,
  question: CircleHelp,
  warning: TriangleAlert,
  alert: TriangleAlert,
  danger: TriangleAlert,
  error: TriangleAlert,
  power: Power,
  enable: Power,
  disable: Power,
  expand: Maximize2,
  maximize: Maximize2,
  chevrondown: ChevronDown,
  chevronup: ChevronUp,
  chevronleft: ChevronLeft,
  chevronright: ChevronRight,
  arrowup: ArrowUp,
  arrowdown: ArrowDown
}

/** 尺寸后缀：`OutlineRegular` / `OutlineMedium` / `FillSmall` … */
const SIZE_SUFFIX = /(Outline|Fill|Regular|Medium|Small|Large|Tiny|Mini)+$/g

/** 把 dsh 的图标名归一成查表用的键。 */
export function normalizeDshIconName(name: string): string {
  let value = name.trim()
  if (value.startsWith('Icon')) value = value.slice(4)
  value = value.replace(SIZE_SUFFIX, '')
  return value.replace(/[-_\s]/g, '').toLowerCase()
}

/** 查到就返回 lucide 组件；查不到返回 `undefined`（交给占位层）。 */
export function resolveDshIcon(name: string): DshIconComponent | undefined {
  return ICON_TABLE[normalizeDshIconName(name)]
}
