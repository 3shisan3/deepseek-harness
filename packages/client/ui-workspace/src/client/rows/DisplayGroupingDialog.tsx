/**
 * Reversible display-grouping rules and local JSON mapping import/export modal.
 * Edits only client-side display grouping (never execution cwd, schedules, or logs).
 */
import { type ChangeEvent, useCallback, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { DisplayGroupRule, DisplayGroupTarget, DisplayGroupingConfig } from '../../types.ts'
import type { WorkspaceBrowserProps } from '../contract/slots.ts'
import {
  normalizeDisplayGrouping, parseDisplayGroupingJson, resolveTargetWorkspace,
  serializeDisplayGroupingJson, targetForWorkspace, type DisplayGroupingParseErrorCode,
  type ScheduleSessionIndex,
} from '../display-grouping.ts'
import css from './DisplayGroupingDialog.module.css'

type Props = Pick<WorkspaceBrowserProps, 't' | 'copyDisplayGroupingJson'> & {
  open: boolean
  onClose: () => void
  workspaces: readonly WorkspaceView[]
  list: SessionListState
  localConfig: DisplayGroupingConfig | undefined
  hostConfig: DisplayGroupingConfig | undefined
  scheduleIndex: ScheduleSessionIndex
  onUpsertRule: (rule: DisplayGroupRule) => void
  onRemoveRule: (ruleId: string) => void
  onToggleRule: (ruleId: string, enabled: boolean) => void
  onClearSessionOverride: (sessionId: string) => void
  onImport: (mapping: DisplayGroupingConfig, mode: 'merge' | 'replace') => void
  onReset: () => void
}

/** Resolve a readable target Workspace label for rule/override rows. */
function targetLabel(
  target: DisplayGroupTarget | null,
  workspaces: readonly WorkspaceView[],
  t: Props['t'],
): string {
  if (target === null) return t('displayGroup.originalWorkspace')
  const matched = resolveTargetWorkspace(target, workspaces)
  if (matched !== undefined) return matched.title
  return target.workspaceTitle ?? target.workspacePath ?? target.workspaceId ?? t('displayGroup.originalWorkspace')
}

/** Summarize a rule's matchers into a readable localized line. */
function ruleSummary(rule: DisplayGroupRule, t: Props['t']): string {
  const parts: string[] = []
  if (rule.scheduleTitle !== undefined && rule.scheduleTitle.trim() !== '') {
    parts.push(t('displayGroup.ruleSummary.schedule', { value: rule.scheduleTitle }))
  } else if (rule.scheduleId !== undefined && rule.scheduleId.trim() !== '') {
    parts.push(t('displayGroup.ruleSummary.scheduleId', { value: rule.scheduleId }))
  }
  if (rule.sourceCwd !== undefined && rule.sourceCwd.trim() !== '') {
    parts.push(t(
      rule.includeSubdirs === true ? 'displayGroup.ruleSummary.cwdSubdirs' : 'displayGroup.ruleSummary.cwd',
      { value: rule.sourceCwd },
    ))
  }
  if (rule.titlePrefix !== undefined && rule.titlePrefix.trim() !== '') {
    parts.push(t('displayGroup.ruleSummary.titlePrefix', { value: rule.titlePrefix }))
  }
  if (rule.titleIncludes !== undefined && rule.titleIncludes.trim() !== '') {
    parts.push(t('displayGroup.ruleSummary.titleIncludes', { value: rule.titleIncludes }))
  }
  return parts.join(' · ')
}

function parseErrorMessage(code: DisplayGroupingParseErrorCode, t: Props['t']): string {
  switch (code) {
    case 'invalidJson': return t('displayGroup.import.invalidJson')
    case 'invalidRoot': return t('displayGroup.import.invalidRoot')
    case 'invalidSessions': return t('displayGroup.import.invalidSessions')
    case 'invalidRules': return t('displayGroup.import.invalidRules')
  }
}

function LocalRuleRow({ rule, targetName, summaryText, onToggle, onRemove, t }: {
  rule: DisplayGroupRule
  targetName: string
  summaryText: string
  onToggle: (ruleId: string, enabled: boolean) => void
  onRemove: (ruleId: string) => void
  t: Props['t']
}) {
  const handleToggle = useCallback((): void => { onToggle(rule.id, rule.enabled === false) }, [onToggle, rule.enabled, rule.id])
  const handleRemove = useCallback((): void => { onRemove(rule.id) }, [onRemove, rule.id])
  return (
    <li className={css.item}>
      <div className={css.itemMain}>
        <div className={css.itemTitle}>{t('displayGroup.item.target', { name: targetName })}</div>
        <div className={css.itemMeta}>{summaryText}</div>
      </div>
      <div className={css.itemControls}>
        <Button variant="outline" onClick={handleToggle}>
          {rule.enabled === false ? t('displayGroup.dialog.enable') : t('displayGroup.dialog.disable')}
        </Button>
        <Button variant="outline" onClick={handleRemove}>{t('displayGroup.dialog.remove')}</Button>
      </div>
    </li>
  )
}

function LocalSessionOverrideRow({ sessionId, sessionTitle, targetName, onClear, t }: {
  sessionId: string
  sessionTitle: string
  targetName: string
  onClear: (sessionId: string) => void
  t: Props['t']
}) {
  const handleClear = useCallback((): void => { onClear(sessionId) }, [onClear, sessionId])
  return (
    <li className={css.item}>
      <div className={css.itemMain}>
        <div className={css.itemTitle}>{sessionTitle}</div>
        <div className={css.itemMeta}>{t('displayGroup.item.target', { name: targetName })}</div>
      </div>
      <Button variant="outline" onClick={handleClear}>{t('displayGroup.dialog.remove')}</Button>
    </li>
  )
}

/**
 * Modal for managing cross-Workspace display-grouping rules, per-Session overrides,
 * and importing/exporting local JSON mappings.
 * @param props - current Workspaces, mappings, schedule catalog index, and store actions.
 * @returns the display-grouping modal.
 */
export function DisplayGroupingDialog({
  open, onClose, workspaces, list, localConfig, hostConfig, scheduleIndex,
  onUpsertRule, onRemoveRule, onToggleRule, onClearSessionOverride, onImport, onReset,
  copyDisplayGroupingJson, t,
}: Props) {
  const local = normalizeDisplayGrouping(localConfig)
  const host = normalizeDisplayGrouping(hostConfig)
  const [targetWorkspaceId, setTargetWorkspaceId] = useState<string>(() => workspaces[0]?.workspaceId ?? '')
  const [selectedScheduleId, setSelectedScheduleId] = useState('')
  const [scheduleTitle, setScheduleTitle] = useState('')
  const [sourceCwd, setSourceCwd] = useState('')
  const [includeSubdirs, setIncludeSubdirs] = useState(false)
  const [titlePrefix, setTitlePrefix] = useState('')
  const [draft, setJsonDraft] = useState<string>()
  const jsonDraft = draft ?? serializeDisplayGroupingJson(localConfig)
  const [importError, setImportError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const pendingFile = useRef<File | undefined>(undefined)

  const resolvedTargetId = workspaces.some(ws => ws.workspaceId === targetWorkspaceId)
    ? targetWorkspaceId
    : (workspaces[0]?.workspaceId ?? '')

  const handleScheduleSelect = useCallback((event: ChangeEvent<HTMLSelectElement>): void => {
    const id = event.target.value
    setSelectedScheduleId(id)
    const task = scheduleIndex.byId.get(id)
    setScheduleTitle(task?.title ?? '')
    setSourceCwd(task?.createCwd ?? '')
    setIncludeSubdirs(false)
  }, [scheduleIndex.byId])

  const canAddRule = resolvedTargetId !== '' && (
    selectedScheduleId.trim() !== ''
    || scheduleTitle.trim() !== ''
    || sourceCwd.trim() !== ''
    || titlePrefix.trim() !== ''
  )

  const handleAddRule = useCallback((): void => {
    const targetWorkspace = workspaces.find(ws => ws.workspaceId === resolvedTargetId)
    if (targetWorkspace === undefined || !canAddRule) return
    const rule: DisplayGroupRule = {
      id: `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      target: targetForWorkspace(targetWorkspace),
      enabled: true,
      ...(selectedScheduleId.trim() === '' ? {} : { scheduleId: selectedScheduleId.trim() }),
      ...(scheduleTitle.trim() === '' ? {} : { scheduleTitle: scheduleTitle.trim() }),
      ...(sourceCwd.trim() === '' ? {} : { sourceCwd: sourceCwd.trim() }),
      ...(sourceCwd.trim() !== '' && includeSubdirs ? { includeSubdirs: true } : {}),
      ...(titlePrefix.trim() === '' ? {} : { titlePrefix: titlePrefix.trim() }),
    }
    onUpsertRule(rule)
    setSelectedScheduleId('')
    setScheduleTitle('')
    setSourceCwd('')
    setIncludeSubdirs(false)
    setTitlePrefix('')
  }, [canAddRule, includeSubdirs, onUpsertRule, resolvedTargetId, scheduleTitle, selectedScheduleId, sourceCwd, titlePrefix, workspaces])

  const applyImport = useCallback((mode: 'merge' | 'replace'): void => {
    const parsed = parseDisplayGroupingJson(jsonDraft)
    if (!parsed.ok) {
      setImportError(parseErrorMessage(parsed.error, t))
      return
    }
    if (mode === 'replace' && parsed.value.rules.length === 0 && Object.keys(parsed.value.sessions).length === 0) {
      setImportError(t('displayGroup.import.empty'))
      return
    }
    setImportError(null)
    onImport(parsed.value, mode)
    setJsonDraft(undefined)
  }, [jsonDraft, onImport, t])

  const handleFileChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    pendingFile.current = file
    setJsonDraft('')
    setImportError(null)
    void file.text().then((text) => {
      if (pendingFile.current !== file) return
      pendingFile.current = undefined
      setJsonDraft(text)
      const parsed = parseDisplayGroupingJson(text)
      if (!parsed.ok) {
        setImportError(parseErrorMessage(parsed.error, t))
        return
      }
      setImportError(null)
    }, () => {
      if (pendingFile.current !== file) return
      pendingFile.current = undefined
      setImportError(t('displayGroup.import.readFailed'))
    })
  }, [t])

  const handleResetAll = useCallback((): void => {
    pendingFile.current = undefined
    onReset()
    setJsonDraft(undefined)
    setImportError(null)
  }, [onReset])

  const handleOpenFilePicker = useCallback((): void => {
    fileInputRef.current?.click()
  }, [])

  const handleImportMerge = useCallback((): void => {
    applyImport('merge')
  }, [applyImport])

  const handleImportReplace = useCallback((): void => {
    applyImport('replace')
  }, [applyImport])

  const handleCopyJson = useCallback((): void => {
    pendingFile.current = undefined
    const serialized = serializeDisplayGroupingJson(localConfig)
    setJsonDraft(undefined)
    setImportError(null)
    void copyDisplayGroupingJson(serialized)
  }, [copyDisplayGroupingJson, localConfig])

  const localSessionEntries = Object.entries(local.sessions)
  const hasLocalData = localSessionEntries.length > 0 || local.rules.length > 0

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeLabel={t('close')}
      title={t('displayGroup.dialog.title')}
      description={t('displayGroup.dialog.desc')}
      footer={(
        <div className={css.footer}>
          <Button variant="outline" disabled={!hasLocalData} onClick={handleResetAll}>
            {t('displayGroup.dialog.resetAll')}
          </Button>
          <Button variant="primary" onClick={onClose}>{t('close')}</Button>
        </div>
      )}
    >
      <div className={css.body}>
        <div className={css.section}>
          <div className={css.sectionTitle}>{t('displayGroup.dialog.addRule')}</div>
          <div className={css.formGrid}>
            <select
              className={css.select}
              aria-label={t('displayGroup.field.targetWorkspace')}
              value={resolvedTargetId}
              onChange={(e) => { setTargetWorkspaceId(e.target.value) }}
              disabled={workspaces.length === 0}
            >
              {workspaces.map(workspace => (
                <option key={workspace.workspaceId} value={workspace.workspaceId}>
                  {workspace.title}
                </option>
              ))}
            </select>
            {scheduleIndex.tasks.length > 0 && (
              <select
                className={css.select}
                aria-label={t('displayGroup.field.scheduleTask')}
                value={selectedScheduleId}
                onChange={handleScheduleSelect}
              >
                <option value="">{t('displayGroup.field.scheduleTaskNone')}</option>
                {scheduleIndex.tasks.map(task => (
                  <option key={task.scheduleId} value={task.scheduleId}>{task.title}</option>
                ))}
              </select>
            )}
            <input
              className={css.input}
              type="text"
              aria-label={t('displayGroup.field.scheduleTitle')}
              placeholder={t('displayGroup.field.scheduleTitlePlaceholder')}
              value={scheduleTitle}
              onChange={(e) => { setScheduleTitle(e.target.value) }}
            />
            <input
              className={css.input}
              type="text"
              aria-label={t('displayGroup.field.sourceCwd')}
              placeholder={t('displayGroup.field.sourceCwdPlaceholder')}
              value={sourceCwd}
              onChange={(e) => { setSourceCwd(e.target.value) }}
            />
            {sourceCwd.trim() !== '' && (
              <label className={css.checkboxRow}>
                <input
                  type="checkbox"
                  checked={includeSubdirs}
                  onChange={(e) => { setIncludeSubdirs(e.target.checked) }}
                />
                <span>{t('displayGroup.field.includeSubdirs')}</span>
              </label>
            )}
            <input
              className={css.input}
              type="text"
              aria-label={t('displayGroup.field.titlePrefix')}
              placeholder={t('displayGroup.field.titlePrefixPlaceholder')}
              value={titlePrefix}
              onChange={(e) => { setTitlePrefix(e.target.value) }}
            />
            <div className={css.actionsRow}>
              <Button variant="outline" disabled={!canAddRule} onClick={handleAddRule}>
                {t('displayGroup.dialog.addRuleAction')}
              </Button>
            </div>
          </div>
        </div>

        <div className={css.section}>
          <div className={css.sectionTitle}>{t('displayGroup.dialog.rulesSection')}</div>
          {local.rules.length === 0 && host.rules.length === 0 ? (
            <div className={css.hint}>{t('displayGroup.dialog.noRules')}</div>
          ) : (
            <ul className={css.list}>
              {local.rules.map(rule => (
                <LocalRuleRow
                  key={rule.id}
                  rule={rule}
                  targetName={targetLabel(rule.target, workspaces, t)}
                  summaryText={ruleSummary(rule, t)}
                  onToggle={onToggleRule}
                  onRemove={onRemoveRule}
                  t={t}
                />
              ))}
              {host.rules.map(rule => (
                <li key={`host:${rule.id}`} className={css.item}>
                  <div className={css.itemMain}>
                    <div className={css.itemTitle}>
                      {t('displayGroup.item.target', { name: targetLabel(rule.target, workspaces, t) })}
                    </div>
                    <div className={css.itemMeta}>{ruleSummary(rule, t)}</div>
                  </div>
                  <span className={css.badge}>{t('displayGroup.badge.hostConfig')}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {localSessionEntries.length > 0 && (
          <div className={css.section}>
            <div className={css.sectionTitle}>{t('displayGroup.dialog.sessionsSection')}</div>
            <ul className={css.list}>
              {localSessionEntries.map(([sessionId, target]) => {
                const summary = list.byId[sessionId as keyof typeof list.byId]
                const sessionTitle = summary?.title?.trim() || summary?.displayTitle || sessionId
                return (
                  <LocalSessionOverrideRow
                    key={sessionId}
                    sessionId={sessionId}
                    sessionTitle={sessionTitle}
                    targetName={targetLabel(target, workspaces, t)}
                    onClear={onClearSessionOverride}
                    t={t}
                  />
                )
              })}
            </ul>
          </div>
        )}

        <div className={css.section}>
          <div className={css.sectionTitle}>{t('displayGroup.dialog.importSection')}</div>
          <div className={css.hint}>{t('displayGroup.dialog.importHint')}</div>
          <input
            ref={fileInputRef}
            className={css.fileInput}
            type="file"
            accept=".json,application/json"
            aria-label={t('displayGroup.dialog.importFile')}
            onChange={handleFileChange}
          />
          <textarea
            className={css.textarea}
            aria-label={t('displayGroup.dialog.jsonLabel')}
            placeholder={t('displayGroup.dialog.jsonPlaceholder')}
            value={jsonDraft}
            onChange={(e) => {
              pendingFile.current = undefined
              setJsonDraft(e.target.value)
              setImportError(null)
            }}
          />
          {importError !== null && <div className={css.error} role="alert">{importError}</div>}
          <div className={css.actionsRow}>
            <Button variant="outline" onClick={handleOpenFilePicker}>
              {t('displayGroup.dialog.importFile')}
            </Button>
            <Button variant="outline" onClick={handleImportMerge}>
              {t('displayGroup.dialog.importMerge')}
            </Button>
            <Button variant="outline" onClick={handleImportReplace}>
              {t('displayGroup.dialog.importReplace')}
            </Button>
            <Button variant="outline" onClick={handleCopyJson}>
              {t('displayGroup.dialog.copyJson')}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
