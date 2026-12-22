// renderable-chat-items 套件入口：按原顺序执行用例，输出 PASS 行与总数。
// 拆分自原单文件 program.ts（S-252，2026-10-28）。

import { loadBuildRenderableChatItems } from './fixtures'
import {
  testNoArtifacts,
  testArrayMiddleSplit,
  testFragmentTimestamps,
  testRelocatedArtifactCutTime,
  testArrayEdgeSplits,
  testStringSingleBlockSemantics,
  testBetweenMessagesAndTail,
  testLegacyStatusFiltering,
  testMultipleArtifactsAndReloadStability
} from './compaction-tests'
import {
  testNoLiveState,
  testLiveStateWithDraft,
  testLiveStateAppendedAfterArtifact,
  testLiveStateWithAnchorKeepsAssistantWhole,
  testManualCompressionCompletionStaysAtTail,
  testFailedCompressionLeavesPlainMessages,
  testCompletedArtifactPlusLiveStateFallsBackToTail,
  testLiveDraftAppendsCoalesce,
  testInvertedTimestampPairStillRenders
} from './live-state-tests'
import {
  testAnchorSplitKeepsToolResultPair,
  testAnchorFallsBackWhenToolUseGone,
  testLiveAnchorKeepsMessageWholeUntilComplete,
  testCompletedAnchorSplitsAfterLiveStops
} from './anchor-tests'
import {
  testPendingInsertStaysPlainUntilSettled,
  testInsertedRunCutContract,
  testSettledInsertSplitsAssistantAtCut,
  testSettledInsertBeforePendingToolUseKeepsToolPair,
  testSettledInsertAtBlockZeroProducesNoEmptyFragment,
  testMultipleInsertsSplitInOrder,
  testInsertDuringStringStreamKeepsLaterCharsBelow,
  testSettledInsertMissingTargetStaysPlain,
  testInsertCutCoexistsWithCompressionCut,
  testTwoInsertsAtSameCutPointStayInOrder
} from './insert-tests'

const tests: Array<[string, () => void | Promise<void>]> = [
  ['no artifacts', testNoArtifacts],
  ['array middle split', testArrayMiddleSplit],
  ['fragment timestamps chain and total elapsed', testFragmentTimestamps],
  ['relocated artifact cut time uses meta cutAt', testRelocatedArtifactCutTime],
  ['array edge splits', testArrayEdgeSplits],
  ['string single-block semantics', testStringSingleBlockSemantics],
  ['between messages and transcript tail', testBetweenMessagesAndTail],
  ['legacy compression status filtering', testLegacyStatusFiltering],
  ['multiple artifacts and reload stability', testMultipleArtifactsAndReloadStability],
  ['no live state renders no live item', testNoLiveState],
  ['live state with draft produces live item', testLiveStateWithDraft],
  ['live state with display anchor keeps assistant whole', testLiveStateWithAnchorKeepsAssistantWhole],
  ['live state appends after artifact pair', testLiveStateAppendedAfterArtifact],
  ['manual compression live and completion stay at tail', testManualCompressionCompletionStaysAtTail],
  ['failed compression leaves plain messages', testFailedCompressionLeavesPlainMessages],
  ['completed artifact plus live state only appends tail card', testCompletedArtifactPlusLiveStateFallsBackToTail],
  ['anchor split keeps tool_use with its inline result', testAnchorSplitKeepsToolResultPair],
  ['anchor falls back to block count when tool use is gone', testAnchorFallsBackWhenToolUseGone],
  ['live anchor keeps message whole until compression completes', testLiveAnchorKeepsMessageWholeUntilComplete],
  ['completed anchor splits after live stops', testCompletedAnchorSplitsAfterLiveStops],
  ['live draft chunks coalesce into one notification', testLiveDraftAppendsCoalesce],
  ['inverted timestamp pair still renders', testInvertedTimestampPairStillRenders],
  ['pending inserted message stays plain until settled', testPendingInsertStaysPlainUntilSettled],
  ['inserted run cut contract', testInsertedRunCutContract],
  ['settled insert splits assistant at cut', testSettledInsertSplitsAssistantAtCut],
  ['settled insert before pending tool keeps tool pair', testSettledInsertBeforePendingToolUseKeepsToolPair],
  ['insert at block zero avoids empty fragment', testSettledInsertAtBlockZeroProducesNoEmptyFragment],
  ['multiple inserts split assistant in order', testMultipleInsertsSplitInOrder],
  ['insert during string stream keeps later chars below', testInsertDuringStringStreamKeepsLaterCharsBelow],
  ['settled insert missing target stays plain', testSettledInsertMissingTargetStaysPlain],
  ['insert cut coexists with compression cut', testInsertCutCoexistsWithCompressionCut],
  ['two inserts at same cut point stay in order', testTwoInsertsAtSameCutPointStayInOrder]
]

async function main(): Promise<void> {
  ;(globalThis as unknown as { window: unknown }).window = {
    electron: {
      ipcRenderer: {
        invoke: async () => undefined,
        send: () => undefined,
        on: () => undefined,
        removeListener: () => undefined
      }
    }
  }

  await loadBuildRenderableChatItems()

  for (const [name, run] of tests) {
    await run()
    console.log(`PASS: ${name}`)
  }

  console.log(`Renderable chat item tests passed: ${tests.length}`)
}

void main()
