import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { listCommands, type CommandCatalogItem } from '@renderer/lib/commands/command-loader'
import { useSkillsStore } from '@renderer/stores/skills-store'
import { resolvePluginsForProject, useAppPluginStore } from '@renderer/stores/app-plugin-store'
import { APP_PLUGIN_DESCRIPTORS, type AppPluginId } from '@renderer/lib/app-plugin/types'
import { getSlashCommandQuery, scoreSlashCommand } from './utils'
import {
  createPluginReferenceNode, createTextReplacementNode,
  replaceEditorRange, type EditorDocumentNode, type SelectedFileItem
} from '@renderer/lib/select-file-editor'
import { getAppPluginPromptContent } from './utils'
import type { SlashSuggestionItem, AppPluginPromptItem } from './types'
import { BUILTIN_SLASH_COMMANDS, MAX_SLASH_COMMAND_RESULTS } from './types'
import { useDshTriggerCandidates } from './use-dsh-trigger-candidates'
import { replaceLeadingTriggerToken } from '@renderer/lib/plugins/dsh-trigger-candidates'

interface UseSlashCommandsOptions {
  text: string
  workingFolder?: string
  activeProjectId: string | null
  editorRef: React.RefObject<{ getSelectionOffsets: () => { start: number; end: number }; focusAtEnd: () => void } | null>
  editorSelection: { start: number; end: number }
  selectedFiles: SelectedFileItem[]
  selectedFilesRef: React.RefObject<SelectedFileItem[]>
  documentRef: React.RefObject<EditorDocumentNode[]>
  applyEditorStateFromSerializedText: (text: string, files?: SelectedFileItem[]) => void
  focusInputAtEnd: () => void
  setSelectedSkill: (name: string | null) => void
  setSelectedFiles: React.Dispatch<React.SetStateAction<SelectedFileItem[]>>
  setDocumentNodes: React.Dispatch<React.SetStateAction<EditorDocumentNode[]>>
  slashListRef: React.RefObject<HTMLDivElement | null>
}

export function useSlashCommands(opts: UseSlashCommandsOptions) {
  const { t } = useTranslation('chat')
  const [slashCommands, setSlashCommands] = React.useState<CommandCatalogItem[]>([])
  const [slashCommandsLoading, setSlashCommandsLoading] = React.useState(false)
  const [selectedSlashIndex, setSelectedSlashIndex] = React.useState(0)
  const { installedSkills, skillsLoading, loadSkills } = useSkillsStore(
    useShallow((s) => ({
      installedSkills: s.skills,
      skillsLoading: s.loading,
      loadSkills: s.loadSkills
    }))
  )
  const pluginsByProject = useAppPluginStore((s) => s.pluginsByProject)

  const slashQuery = React.useMemo(() => getSlashCommandQuery(opts.text), [opts.text])

  /**
   * T-398 判据 3：Esc 关菜单、但 `/` 必须留在文本里。
   *
   * 菜单是开/关是从 `text` 推出来的，所以「关」不能靠改字 —— 只能记一个闩。
   * 闩在**文本一变就解**：Esc 之后不再自动弹，一敲字就重新待命。
   */
  const [slashDismissed, setSlashDismissed] = React.useState(false)
  React.useEffect(() => { setSlashDismissed(false) }, [opts.text])
  const slashMenuOpen = slashQuery !== null && !slashDismissed
  const dismissSlashMenu = React.useCallback(() => { setSlashDismissed(true) }, [])

  /**
   * T-398：插件注册的 `/` 补全源。没装补全插件时 `hasSources === false`、`groups` 恒空，
   * 下面的合成逻辑等于不执行 —— `/` 菜单保持本单之前的样子。
   */
  const dshTrigger = useDshTriggerCandidates('/', slashMenuOpen ? slashQuery : null)

  const slashSuggestionsLoading = slashCommandsLoading || skillsLoading || dshTrigger.loading

  const availableAppPlugins = React.useMemo<AppPluginPromptItem[]>(() => {
    const projectPlugins = resolvePluginsForProject(pluginsByProject, opts.activeProjectId)
    return APP_PLUGIN_DESCRIPTORS.filter((d) => !d.hidden)
      .map((descriptor) => {
        const plugin = projectPlugins.find((item) => item.id === descriptor.id)
        if (!plugin?.enabled) return null
        return {
          id: descriptor.id,
          title: t(`plugin.items.${descriptor.id}.title`, { ns: 'settings', defaultValue: descriptor.id }),
          description: t(`plugin.items.${descriptor.id}.description`, { ns: 'settings', defaultValue: '' })
        }
      })
      .filter((item): item is AppPluginPromptItem => item !== null)
  }, [opts.activeProjectId, pluginsByProject, t])

  const triggerSuggestions = React.useMemo<SlashSuggestionItem[]>(() => {
    if (!dshTrigger.hasSources) return []
    return dshTrigger.groups.flatMap((group) =>
      group.rows.map((row) => ({
        key: row.key,
        name: row.name,
        label: row.label,
        summary: row.description,
        kind: 'trigger' as const,
        sourceName: group.sourceName,
        hint: row.hint,
        triggerRow: row
      }))
    )
  }, [dshTrigger.groups, dshTrigger.hasSources])

  const filteredSlashSuggestions = React.useMemo(() => {
    const query = slashQuery ?? ''
    const suggestionsByIdentity = new Map<string, SlashSuggestionItem>()

    for (const command of [...BUILTIN_SLASH_COMMANDS, ...slashCommands]) {
      suggestionsByIdentity.set(`command:${command.name.toLowerCase()}`, {
        key: `command:${command.name}`,
        name: command.name,
        summary: command.summary,
        kind: 'command'
      })
    }

    for (const plugin of availableAppPlugins) {
      suggestionsByIdentity.set(`plugin:${plugin.id}`, {
        key: `plugin:${plugin.id}`,
        name: plugin.id,
        label: plugin.title,
        summary: plugin.description,
        kind: 'plugin',
        pluginId: plugin.id
      })
    }

    const appPluginIds = new Set(
      APP_PLUGIN_DESCRIPTORS.filter((d) => !d.hidden).map((d) => d.id)
    )
    for (const skill of installedSkills) {
      if (appPluginIds.has(skill.name as AppPluginId)) continue
      suggestionsByIdentity.set(`skill:${skill.name.toLowerCase()}`, {
        key: `skill:${skill.name}`,
        name: skill.name,
        summary: skill.description,
        kind: 'skill'
      })
    }

    const builtin = [...suggestionsByIdentity.values()]
      .map((item) => ({ item, score: scoreSlashCommand(item.name, query) }))
      .filter((item) => Number.isFinite(item.score))
      .sort((left, right) => {
        if (left.score !== right.score) return left.score - right.score
        if (left.item.kind !== right.item.kind) {
          const order = { command: 0, plugin: 1, skill: 2, trigger: 3 }
          return order[left.item.kind] - order[right.item.kind]
        }
        return left.item.name.localeCompare(right.item.name, undefined, { sensitivity: 'base' })
      })
      .slice(0, MAX_SLASH_COMMAND_RESULTS)
      .map((item) => item.item)

    // 插件源给出的候选排在内置项前面：dsh 按 `order` 升序，那里插件常用 0，
    // 内置命令放在最上面会把插件的开关/补全全顶到不可见区。
    return [...triggerSuggestions, ...builtin]
  }, [availableAppPlugins, installedSkills, slashCommands, slashQuery, triggerSuggestions])

  React.useEffect(() => {
    if (!slashMenuOpen) {
      setSelectedSlashIndex(0)
      setSlashCommandsLoading(false)
      return
    }
    let cancelled = false
    setSlashCommandsLoading(true)
    void Promise.all([listCommands(), loadSkills()])
      .then(([commands]) => { if (!cancelled) setSlashCommands(commands) })
      .finally(() => { if (!cancelled) setSlashCommandsLoading(false) })
    return () => { cancelled = true }
  }, [loadSkills, slashMenuOpen])

  React.useEffect(() => { setSelectedSlashIndex(0) }, [slashQuery])

  React.useEffect(() => {
    if (!slashMenuOpen) return
    const items = opts.slashListRef.current?.querySelectorAll('button')
    items?.[selectedSlashIndex]?.scrollIntoView({ block: 'nearest' })
  }, [selectedSlashIndex, slashMenuOpen])

  const insertSlashCommand = React.useCallback(
    (commandName: string) => {
      opts.setSelectedSkill(null)
      opts.applyEditorStateFromSerializedText(`/${commandName} `, opts.selectedFiles)
      requestAnimationFrame(() => opts.focusInputAtEnd())
    },
    [opts.applyEditorStateFromSerializedText, opts.focusInputAtEnd, opts.selectedFiles, opts.setSelectedSkill]
  )

  const selectSlashSkill = React.useCallback(
    (skillName: string) => {
      opts.setSelectedSkill(skillName)
      opts.applyEditorStateFromSerializedText('')
      requestAnimationFrame(() => opts.focusInputAtEnd())
    },
    [opts.applyEditorStateFromSerializedText, opts.focusInputAtEnd, opts.setSelectedSkill]
  )

  const insertPluginPrompt = React.useCallback(
    (pluginId: AppPluginId, replaceAll = false) => {
      opts.setSelectedSkill(null)
      const plugin = availableAppPlugins.find((item) => item.id === pluginId)
      const label = plugin?.title ?? pluginId
      const pluginNode = createPluginReferenceNode(pluginId, label, getAppPluginPromptContent(pluginId))
      const pluginDocument: EditorDocumentNode[] = [pluginNode, createTextReplacementNode('\n')]

      if (replaceAll) {
        opts.setDocumentNodes(pluginDocument)
        opts.setSelectedFiles([])
        requestAnimationFrame(() => opts.focusInputAtEnd())
        return
      }

      if (opts.documentRef.current.some((node) => node.type === 'plugin' && node.pluginId === pluginId)) {
        requestAnimationFrame(() => opts.focusInputAtEnd())
        return
      }

      const selection = opts.editorRef.current?.getSelectionOffsets() ?? opts.editorSelection
      const nextDocument = replaceEditorRange(
        opts.documentRef.current, opts.selectedFilesRef.current,
        selection.start, selection.end, pluginDocument
      )
      const referencedFileIds = new Set(
        nextDocument
          .filter((node): node is Extract<EditorDocumentNode, { type: 'file' }> => node.type === 'file')
          .map((node) => node.fileId)
      )
      opts.setDocumentNodes(nextDocument)
      opts.setSelectedFiles((currentFiles) => currentFiles.filter((file) => referencedFileIds.has(file.id)))
      requestAnimationFrame(() => opts.focusInputAtEnd())
    },
    [availableAppPlugins, opts]
  )

  /**
   * T-398：选中一条插件候选。
   *
   * 插入位置按 dsh 的 `leading` 语义：`getSlashCommandQuery` 只在「整段文本开头（允许前置空白）
   * 且 `/query` 到尾巴」时成立，所以待替换的就是开头空白之后到末尾这一段。
   * `onPick` 返空串 = 只清掉 `/query`、不插字（composer-ease 的开关行就是这个语义）。
   */
  const insertTriggerCandidate = React.useCallback(
    (row: NonNullable<SlashSuggestionItem['triggerRow']>) => {
      void dshTrigger.pick(row).then((inserted) => {
        opts.applyEditorStateFromSerializedText(
          replaceLeadingTriggerToken(opts.text, '/', inserted),
          opts.selectedFiles
        )
        requestAnimationFrame(() => opts.focusInputAtEnd())
      })
    },
    [dshTrigger, opts.applyEditorStateFromSerializedText, opts.focusInputAtEnd, opts.selectedFiles, opts.text]
  )

  const applySlashSuggestion = React.useCallback(
    (item: SlashSuggestionItem) => {
      if (item.kind === 'trigger') {
        if (item.triggerRow) insertTriggerCandidate(item.triggerRow)
        return
      }
      if (item.kind === 'skill') { selectSlashSkill(item.name); return }
      if (item.kind === 'plugin' && item.pluginId) { insertPluginPrompt(item.pluginId, true); return }
      insertSlashCommand(item.name)
    },
    [insertPluginPrompt, insertSlashCommand, insertTriggerCandidate, selectSlashSkill]
  )

  return {
    slashQuery, slashMenuOpen, slashSuggestionsLoading,
    filteredSlashSuggestions, selectedSlashIndex, setSelectedSlashIndex,
    availableAppPlugins, insertSlashCommand, selectSlashSkill,
    insertPluginPrompt, applySlashSuggestion,
    /** T-398 判据 3：Esc 关菜单（不动文本）。 */
    dismissSlashMenu,
    /** T-398：超时的源名（弹层拿去显示一句提示，不当错误）。 */
    slashTriggerTimedOut: dshTrigger.timedOut
  }
}

import { useShallow } from 'zustand/react/shallow'
