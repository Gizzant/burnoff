/**
 * @file src/types.mjs
 * Shared JSDoc typedefs for Burnoff hooks, rule dispatch, and pricing/usage contracts.
 */

/**
 * @typedef {'claude-code' | 'antigravity'} BurnoffClient
 */

/**
 * @typedef {'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure' | 'UserPromptSubmit' | 'SessionStart' | 'PreCompact' | 'Stop' | 'SubagentStop' | 'PermissionDenied' | 'PreSkillShellCommand' | 'PreModelSwitch' | 'PostModelSwitch'} HookEventName
 */

/**
 * @typedef {Object} HookEvent
 * @property {boolean} [__canonical]
 * @property {BurnoffClient} client
 * @property {HookEventName | string} hookEventName
 * @property {string} sessionId
 * @property {string} cwd
 * @property {string} toolName
 * @property {string} rawToolName
 * @property {Record<string, any>} toolInput
 * @property {Record<string, any>} rawArgs
 * @property {string} toolUseId
 * @property {string | null} agentId
 * @property {string | null} parentToolUseId
 * @property {boolean} isSidechain
 * @property {string} model
 * @property {string | null} [effort]
 * @property {string} lastUserInput
 * @property {string} transcriptPath
 * @property {boolean} [failed]
 * @property {Record<string, any>} raw
 */

/**
 * @typedef {Object} VerdictSavings
 * @property {number} [tokens]
 * @property {number} [rawTokens]
 * @property {number} [usd]
 */

/**
 * @typedef {Object} Verdict
 * @property {string} [ruleId]
 * @property {string} [detectorId]
 * @property {string[]} [detectorIds]
 * @property {boolean} [triggered]
 * @property {'allow' | 'ask' | 'deny' | 'clamp'} [decision]
 * @property {string} [action]
 * @property {string | null} [reason]
 * @property {Record<string, any>} [verdict]
 * @property {VerdictSavings | null} [savings]
 * @property {string} [additionalContext]
 * @property {Record<string, any>} [updatedInput]
 * @property {boolean} [ring0]
 * @property {string} [subType]
 * @property {string} [snoozeTarget]
 * @property {boolean} [continueOnSnooze]
 * @property {string} [ledgerCategory]
 * @property {boolean} [ring0Violation]
 * @property {boolean} [recordLedgerOnDeny]
 * @property {boolean} [recordLedgerOnAsk]
 * @property {Record<string, any>} [rawResponse]
 */

/**
 * @typedef {Object} PreToolContext
 * @property {Record<string, any>} event
 * @property {Record<string, any>} options
 * @property {BurnoffClient} client
 * @property {Record<string, any>} adapter
 * @property {HookEvent} canonical
 * @property {(res: Record<string, any>) => Record<string, any>} finalize
 * @property {string} toolName
 * @property {string} sessionId
 * @property {string} rawCwd
 * @property {Record<string, any>} cwdOptions
 * @property {string} baseCwd
 * @property {Record<string, any>} policy
 * @property {Record<string, any>} guardsCfg
 * @property {boolean} shouldPersistState
 * @property {boolean} canRecordLedger
 * @property {Record<string, any> | null} priorSnap
 * @property {Record<string, any>} softPause
 * @property {Record<string, any>} tIn
 * @property {string} command
 * @property {() => Array<Record<string, any>>} [getWalkedCommands]
 * @property {string} rawPath
 * @property {string} modelId
 * @property {string} explicitEventModel
 * @property {string | null} explicitEffort
 * @property {string | null} effortTier
 * @property {string} lastUserInput
 * @property {string} guardMode
 * @property {boolean | undefined} flightMode
 * @property {string} ownerId
 * @property {boolean} isSubagent
 * @property {number} promptTok
 * @property {boolean} strictScopeLockDeny
 * @property {string} [safetyGuardMode]
 * @property {'off' | 'coach' | 'auto'} [effectiveMode]
 * @property {Record<string, any> | null} [externalSafetyGuards]
 * @property {(prior: any, next: any) => any} [appendAdvisory]
 * @property {(verdict: Record<string, any>, targetText: string, extra?: Record<string, any>) => any} [evaluateAskWithSnooze]
 * @property {Record<string, any>} state
 */

/**
 * @typedef {Object} Rule
 * @property {string} id
 * @property {string} [domain]
 * @property {string} [category]
 * @property {string} [severity]
 * @property {string} [defaultSeverity]
 * @property {string} [defaultAction]
 * @property {string} summary
 * @property {HookEventName} hook
 * @property {string} stage
 * @property {string[] | RegExp | '*'} tools
 * @property {(ctx: PreToolContext) => Verdict | null} evaluate
 * @property {(ctx: PreToolContext, verdict?: Verdict) => void} [onSnoozed]
 */

/**
 * @typedef {Object} Usage
 * @property {number} [inputTokens]
 * @property {number} [uncachedTokens]
 * @property {number} [uncached]
 * @property {number} [outputTokens]
 * @property {number} [output]
 * @property {number} [thinkingTokens]
 * @property {number} [cacheReadTokens]
 * @property {number} [cachedTokens]
 * @property {number} [cacheRead]
 * @property {number} [cacheWriteTokens]
 * @property {number} [cacheCreationTokens]
 * @property {number} [cacheWrite5mTokens]
 * @property {number} [cacheWrite1hTokens]
 * @property {number} [totalPromptTokens]
 * @property {number} [promptTokens]
 * @property {string} [model]
 * @property {string} [modelId]
 * @property {string} [serviceTier]
 * @property {number | null} [timestampMs]
 */

/**
 * @typedef {Object} RateCard
 * @property {string} modelId
 * @property {string} rawModel
 * @property {string | null} label
 * @property {boolean} unmappedModel
 * @property {boolean} [unmapped_model]
 * @property {boolean} [unknownModel]
 * @property {number} cachedReadWeight
 * @property {number | null} inputPer1M
 * @property {number | null} cachedReadPer1M
 * @property {number | null} [readPer1M]
 * @property {number | null} write5mPer1M
 * @property {number | null} write1hPer1M
 * @property {number | null} outputPer1M
 * @property {number | null} [baseInputPer1M]
 * @property {number | null} [baseCachedReadPer1M]
 * @property {number | null} [baseWrite5mPer1M]
 * @property {number | null} [baseWrite1hPer1M]
 * @property {number | null} [baseOutputPer1M]
 * @property {boolean} [hasLongContextCliff]
 * @property {number | null} [cliffThresholdTokens]
 * @property {boolean} [inLongContextCliff]
 * @property {boolean} [cliffTriggered]
 * @property {boolean} [preCliffWarningTriggered]
 * @property {boolean} [aboveCliff]
 * @property {number | null} [contextCeiling]
 * @property {number | null} [operationalSoftCeiling]
 * @property {string} [serviceTier]
 * @property {string | null} [scheduleId]
 * @property {number | null} [minCacheableTokens]
 * @property {string | null} [minCacheableSourceUrl]
 * @property {string | null} [minCacheableCheckedOn]
 * @property {number | null} [sharedPoolCeiling]
 * @property {boolean} [outputIncludesThinking]
 * @property {Record<string, any> | null} [upcomingChange]
 * @property {string | null} [reroutedFrom]
 * @property {string | null} [rerouteEffectiveFromUtc]
 * @property {string | null} [assumedModel]
 */

export {};
