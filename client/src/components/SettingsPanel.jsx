import React, { useState, useEffect, useRef } from 'react';
import { Button, IconButton } from './ui/index.jsx';
import { X, Settings, FolderOpen, RotateCcw, Save } from 'lucide-react';
import DirectoryBrowser from './DirectoryBrowser';
import HostsSection from './HostsSection';
import SessionNamingSettings from './SessionNamingSettings';
import DriverSettings from './drivers/DriverSettings';
import PipelineSettings from './pipelines/PipelineSettings';
import AgentSettings from './pipelines/AgentSettings';
import { useToast } from './ToastContext';
import { useOutsideClick } from '../hooks/useOutsideClick';
import { THEME_CHANGE_EVENT, getThemeMode, setThemeMode } from '../theme';
import { getAssistantSettings, saveAssistantSettings } from '../utils/assistantApi';
import { listAgents } from '../utils/pipelinesApi';
import { parseAgent } from '../utils/pipelineRecords';
import { parseLaunchCommand } from '../../../shared/agent-presets.mjs';
import { ASSISTANT_ACP_PROFILES, assistantRefusal } from '../../../shared/assistant-acp-profiles.mjs';

// Mirrors the mobile appearance control: explicit pick, applied instantly.
const APPEARANCE = [['system', 'System'], ['dark', 'Dark'], ['light', 'Light']];

const DEFAULT_NOTIFICATION_COOLDOWN_SECONDS = 30;

// The footer saves General, its driver defaults and Session naming together; other sections save per item.
const TABS = [
  { id: 'general', label: 'General', footer: true },
  { id: 'naming', label: 'Session naming', footer: true },
  { id: 'agents', label: 'Agents', footer: false },
  { id: 'hosts', label: 'Hosts', footer: false },
  { id: 'workflows', label: 'Workflows', footer: false },
];
const tabId = id => `settings-tab-${id}`;
const tabPanelId = id => `settings-tabpanel-${id}`;

export default function SettingsPanel({ onClose, onSaved, evalTarget }) {
  const [defaultPath, setDefaultPath] = useState('');
  const [savedPath, setSavedPath] = useState('');
  const [editorCommand, setEditorCommand] = useState('');
  const [savedEditorCommand, setSavedEditorCommand] = useState('');
  const [terminalFinishCooldownSeconds, setTerminalFinishCooldownSeconds] = useState('');
  const [savedTerminalFinishCooldownSeconds, setSavedTerminalFinishCooldownSeconds] = useState('');
  const [showBrowser, setShowBrowser] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const namingRef = useRef(null);
  const [namingState, setNamingState] = useState({ dirty: false, busy: true, valid: false });
  const driverRef = useRef(null);
  const [driverState, setDriverState] = useState({ dirty: false, busy: false, valid: false });
  const [activeTab, setActiveTab] = useState(evalTarget ? 'workflows' : 'general');
  useEffect(() => { if (evalTarget) setActiveTab('workflows'); }, [evalTarget]);
  const [themeMode, setThemeModeState] = useState(getThemeMode);
  const [assistantSettings, setAssistantSettings] = useState(null);
  const [savedAssistantSettings, setSavedAssistantSettings] = useState(null);
  const [assistantAgents, setAssistantAgents] = useState([]);

  // Theme applies instantly to localStorage + <html data-theme>; a cycle from
  // the sidebar footer while settings are open moves the pressed state here.
  useEffect(() => {
    const sync = () => setThemeModeState(getThemeMode());
    window.addEventListener(THEME_CHANGE_EVENT, sync);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, sync);
  }, []);

  const chooseTheme = mode => {
    setThemeMode(mode);
    setThemeModeState(getThemeMode());
  };
  const [hostsDirty, setHostsDirty] = useState(false);
  const [workflowsDirty, setWorkflowsDirty] = useState(false);
  const [agentsDirty, setAgentsDirty] = useState(false);
  const assistantDirty = assistantSettings !== null && savedAssistantSettings !== null && (assistantSettings.agentId !== savedAssistantSettings.agentId || assistantSettings.effort !== savedAssistantSettings.effort || assistantSettings.fullPermissions !== savedAssistantSettings.fullPermissions);
  const anyDirty = dirty || assistantDirty || namingState.dirty || driverState.dirty;
  const showFooter = TABS.find(tab => tab.id === activeTab).footer;
  // The footer Save covers a panel that may be on a hidden tab, so its blocking problem is named.
  const namingIncomplete = namingState.dirty && !namingState.busy && !namingState.valid;
  const driverIncomplete = driverState.dirty && !driverState.busy && !driverState.valid;
  const cannotSave = saving || namingState.busy || (namingState.dirty && !namingState.valid) || (driverState.dirty && (driverState.busy || !driverState.valid));
  const { showToast } = useToast();
  const assistantAgent = assistantAgents.find(agent => agent.id === assistantSettings?.agentId);
  const assistantProvider = assistantAgent ? parseLaunchCommand(assistantAgent.launchCommand)?.provider : undefined;
  const assistantProfile = ASSISTANT_ACP_PROFILES.find(profile => profile.id === assistantProvider) ?? null;

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const [value, records] = await Promise.all([getAssistantSettings(), listAgents()]);
        if (mounted) { setAssistantSettings(value); setSavedAssistantSettings(value); setAssistantAgents(records.map(parseAgent)); }
      } catch (error) { if (mounted) showToast({ type: 'error', message: error.message }); }
    })();
    return () => { mounted = false; };
  }, [showToast]);

  useEffect(() => {
    fetch('/api/config')
      .then(res => res.ok ? res.json() : Promise.reject(new Error('Failed to load settings')))
      .then(data => {
        const nextDefaultPath = data.defaultPath || '';
        const nextEditorCommand = data.editorCommand || '';
        const nextCooldown = data.terminalFinishCooldownSeconds === undefined || data.terminalFinishCooldownSeconds === null
          ? ''
          : String(data.terminalFinishCooldownSeconds);
        setDefaultPath(nextDefaultPath);
        setSavedPath(nextDefaultPath);
        setEditorCommand(nextEditorCommand);
        setSavedEditorCommand(nextEditorCommand);
        setTerminalFinishCooldownSeconds(nextCooldown);
        setSavedTerminalFinishCooldownSeconds(nextCooldown);
      })
      .catch(() => {
        showToast({ type: 'error', message: 'Failed to load settings' });
      });
  }, [showToast]);

  useEffect(() => {
    setDirty(
      defaultPath !== savedPath ||
      editorCommand !== savedEditorCommand ||
      terminalFinishCooldownSeconds !== savedTerminalFinishCooldownSeconds
    );
  }, [
    defaultPath,
    savedPath,
    editorCommand,
    savedEditorCommand,
    terminalFinishCooldownSeconds,
    savedTerminalFinishCooldownSeconds,
  ]);

  const handleSave = async () => {
    const trimmedCooldown = terminalFinishCooldownSeconds.trim();
    let normalizedCooldown = null;

    if (trimmedCooldown) {
      const parsedCooldown = Number.parseFloat(trimmedCooldown);
      if (!Number.isFinite(parsedCooldown) || parsedCooldown <= 0) {
        showToast({ type: 'error', message: 'Finish cooldown must be a positive number of seconds' });
        return;
      }
      normalizedCooldown = parsedCooldown;
    }

    setSaving(true);
    try {
      if (!await namingRef.current.save() || !await driverRef.current.save()) { setSaving(false); return; }
      const requests = [
        defaultPath
          ? fetch('/api/config/defaultPath', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ value: defaultPath }),
            })
          : fetch('/api/config/defaultPath', { method: 'DELETE' }),
        editorCommand
          ? fetch('/api/config/editorCommand', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ value: editorCommand }),
            })
          : fetch('/api/config/editorCommand', { method: 'DELETE' }),
        normalizedCooldown !== null
          ? fetch('/api/config/terminalFinishCooldownSeconds', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ value: normalizedCooldown }),
            })
          : fetch('/api/config/terminalFinishCooldownSeconds', { method: 'DELETE' }),
      ];
      const responses = await Promise.all(requests);
      if (responses.some(res => !res.ok)) {
        showToast({ type: 'error', message: 'Failed to save settings' });
        setSaving(false);
        return;
      }
      if (assistantDirty) {
        const confirmed = await saveAssistantSettings(assistantSettings);
        setAssistantSettings(confirmed);
        setSavedAssistantSettings(confirmed);
      }
      setSavedPath(defaultPath);
      setSavedEditorCommand(editorCommand);
      setSavedTerminalFinishCooldownSeconds(trimmedCooldown);
      onSaved?.({
        terminalFinishCooldownSeconds: normalizedCooldown,
      });
      showToast({ type: 'success', message: 'Settings saved' });
    } catch (error) {
      showToast({ type: 'error', message: error.message });
    }
    setSaving(false);
  };

  const requestClose = () => {
    const unsaved = anyDirty || hostsDirty || workflowsDirty || agentsDirty;
    if (unsaved && !window.confirm('Close settings and discard unsaved changes?')) return;
    onClose();
  };

  // Every panel stays mounted: the footer calls the naming panel's save() and panels keep local drafts.
  const panelProps = id => ({
    role: 'tabpanel',
    id: tabPanelId(id),
    'aria-labelledby': tabId(id),
    hidden: activeTab !== id,
    style: activeTab === id ? contentStyle : hiddenPanelStyle,
  });

  const handleBrowseSelect = (selectedPath) => {
    setDefaultPath(selectedPath);
    setShowBrowser(false);
  };

  const outsideClick = useOutsideClick(requestClose);

  return (
    <>
      <div style={overlayStyle} data-testid="settings-overlay" {...outsideClick}>
        <div style={panelStyle} role="dialog" aria-modal="true" aria-label="Settings" onClick={e => e.stopPropagation()}>
          {/* Header */}
          <div style={headerStyle}>
            <div style={headerLeftStyle}>
              <Settings size={15} style={{ color: 'var(--accent)' }} />
              <span style={headerTitleStyle}>settings</span>
            </div>

            <IconButton onClick={requestClose}  title="Close settings" aria-label="Close settings">
              <X size={14} />
            </IconButton>
          </div>

          <div role="tablist" aria-label="Settings sections" style={tabListStyle}>
            {TABS.map(tab => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={tabId(tab.id)}
                aria-selected={activeTab === tab.id}
                aria-controls={tabPanelId(tab.id)}
                aria-invalid={(tab.id === 'naming' && namingIncomplete) || (tab.id === 'general' && driverIncomplete)}
                onClick={() => setActiveTab(tab.id)}
                style={activeTab === tab.id ? activeTabStyle : tabStyle}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div {...panelProps('general')}>
            {/* Section: Appearance */}
            <div style={sectionStyle}>
              <div style={sectionLabelStyle}>
                <span style={sectionDotStyle} />
                appearance
              </div>
              <div style={rowStyle}>
                <div style={rowHeaderStyle}>
                  <span style={keyStyle}>themeMode</span>
                  <span style={descStyle}>
                    System follows your OS setting and updates live
                  </span>
                </div>
                <div role="group" aria-label="Appearance" style={appearanceRowStyle}>
                  {APPEARANCE.map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={themeMode === mode}
                      onClick={() => chooseTheme(mode)}
                      style={themeMode === mode ? appearanceActiveStyle : appearanceStyle}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div style={sectionStyle}>
              <div style={sectionLabelStyle}><span style={sectionDotStyle} />Project Assistant</div>
              <div style={rowStyle}>
                <div style={rowHeaderStyle}><span style={keyStyle}>agent</span><span style={descStyle}>Saved agent for new assistant sessions; its model comes from the agent</span></div>
                <select className="ui-input" aria-label="Assistant agent" value={assistantSettings?.agentId ?? ''} disabled={!assistantSettings} onChange={event => setAssistantSettings(current => ({ agentId: event.target.value, effort: null, fullPermissions: event.target.value === '' ? false : current.fullPermissions }))}>
                  <option value="">Choose an agent for the assistant</option>
                  {assistantAgents.map(agent => {
                    const provider = parseLaunchCommand(agent.launchCommand)?.provider ?? null;
                    const reason = ASSISTANT_ACP_PROFILES.some(profile => profile.id === provider) ? null : assistantRefusal(provider);
                    return <option key={agent.id} value={agent.id} disabled={Boolean(reason)}>{agent.name}{reason ? ` — ${reason}` : ''}</option>;
                  })}
                </select>
              </div>
              <div style={rowStyle}>
                <div style={rowHeaderStyle}><span style={keyStyle}>effort</span><span style={descStyle}>{assistantProfile && !assistantProfile.effortOption ? `${assistantProfile.label} takes no effort over ACP` : 'Reasoning effort for new assistant sessions'}</span></div>
                <select className="ui-input" aria-label="Assistant effort" value={assistantSettings?.effort ?? ''} disabled={!assistantSettings || !assistantProfile || assistantProfile.efforts.length === 0} onChange={event => setAssistantSettings(current => ({ ...current, effort: event.target.value || null }))}>
                  <option value="">CLI default</option>
                  {assistantProfile?.efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
                </select>
              </div>
              <div style={rowStyle}>
                <div style={rowHeaderStyle}><span style={keyStyle}>full permissions</span><span style={descStyle}>Let the agent run commands and edit files without asking</span></div>
                <input type="checkbox" aria-label="Assistant full permissions" checked={assistantSettings?.fullPermissions ?? false} disabled={!assistantSettings || !assistantSettings.agentId} onChange={event => setAssistantSettings(current => ({ ...current, fullPermissions: event.target.checked }))} />
              </div>
              {assistantProfile && (assistantSettings?.fullPermissions
                ? <p style={{ color: 'var(--text-muted)', fontSize: 12 }}>{assistantProfile.label} runs in its {assistantProfile.fullMode.id} mode: it runs commands and edits files without asking. Commit, merge, pull request and close still wait for your approval on a proposal card.</p>
                : <p style={{ color: 'var(--text-muted)', fontSize: 12 }}>{assistantProfile.label} is held in its {assistantProfile.heldMode.id} mode, so it acts only through proposals you approve.</p>)}
              <p style={{ color: 'var(--text-muted)', fontSize: 12 }}>Applies the next time the assistant panel connects.</p>
            </div>

            <div style={sectionStyle}>
              <div style={sectionLabelStyle}><span style={sectionDotStyle} />Terminal driver</div>
              <div style={rowStyle}>
                <DriverSettings ref={driverRef} onStateChange={setDriverState} active={activeTab === 'general'} />
              </div>
            </div>

            {/* Section: Paths */}
            <div style={sectionStyle}>
              <div style={sectionLabelStyle}>
                <span style={sectionDotStyle} />
                paths
              </div>

              {/* Default Path Row */}
              <div style={rowStyle}>
                <div style={rowHeaderStyle}>
                  <span style={keyStyle}>defaultPath</span>
                  <span style={descStyle}>
                    Starting directory when adding projects
                  </span>
                </div>
                <div style={valueRowStyle}>
                  <input
                    value={defaultPath}
                    onChange={e => setDefaultPath(e.target.value)}
                    placeholder="~ (home directory)"
                    spellCheck={false}
                    className="ui-input"
                  />
                  <IconButton tone="boxed" aria-label="Browse"
                    onClick={() => setShowBrowser(true)}
                    title="Browse"
                  >
                    <FolderOpen size={13} />
                  </IconButton>
                </div>
              </div>

              <div style={{ ...rowStyle, marginTop: 12 }}>
                <div style={rowHeaderStyle}>
                  <span style={keyStyle}>editorCommand</span>
                  <span style={descStyle}>
                    Command used when opening clicked files. Leave blank for VS Code.
                  </span>
                </div>
                <div style={valueColumnStyle}>
                  <input
                    value={editorCommand}
                    onChange={e => setEditorCommand(e.target.value)}
                    placeholder="code -r"
                    spellCheck={false}
                    className="ui-input"
                  />
                  <span style={hintStyle}>
                    Examples: <code style={inlineCodeStyle}>code -r</code>, <code style={inlineCodeStyle}>cursor -r</code>, <code style={inlineCodeStyle}>windsurf -r</code>
                  </span>
                </div>
              </div>

              <div style={{ ...rowStyle, marginTop: 12 }}>
                <div style={rowHeaderStyle}>
                  <span style={keyStyle}>terminalFinishCooldownSeconds</span>
                  <span style={descStyle}>
                    Seconds a foreground command must run before its return to idle can trigger alerts.
                  </span>
                </div>
                <div style={valueColumnStyle}>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    inputMode="numeric"
                    value={terminalFinishCooldownSeconds}
                    onChange={e => setTerminalFinishCooldownSeconds(e.target.value)}
                    placeholder={String(DEFAULT_NOTIFICATION_COOLDOWN_SECONDS)}
                    spellCheck={false}
                    className="ui-input"
                  />
                  <span style={hintStyle}>
                    Leave blank for the default of <code style={inlineCodeStyle}>{DEFAULT_NOTIFICATION_COOLDOWN_SECONDS}</code> seconds.
                  </span>
                </div>
              </div>
            </div>

          </div>

          <div {...panelProps('naming')}>
            <SessionNamingSettings ref={namingRef} onStateChange={setNamingState} active={activeTab === 'naming'} />
          </div>

          <div {...panelProps('hosts')}>
            <HostsSection onDirtyChange={setHostsDirty} />
          </div>

          <div {...panelProps('agents')}>
            <AgentSettings onDirtyChange={setAgentsDirty} active={activeTab === 'agents'} />
          </div>

          <div {...panelProps('workflows')}>
            <PipelineSettings evalTarget={evalTarget} onDirtyChange={setWorkflowsDirty} active={activeTab === 'workflows'} />
          </div>

          {/* Footer */}
          {showFooter && <div style={footerStyle}>
            <div style={footerLeftStyle}>
              {namingIncomplete ? (
                <span style={{ ...unsavedStyle, color: 'var(--danger)' }}>Session naming has incomplete settings</span>
              ) : driverIncomplete ? (
                <span style={{ ...unsavedStyle, color: 'var(--danger)' }}>Terminal driver has incomplete settings</span>
              ) : anyDirty && (
                <span style={unsavedStyle}>unsaved changes</span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
                <Button
                  onClick={() => {
                    namingRef.current.revert();
                    driverRef.current.revert();
                    setDefaultPath(savedPath);
                    setEditorCommand(savedEditorCommand);
                    setTerminalFinishCooldownSeconds(savedTerminalFinishCooldownSeconds);
                    setAssistantSettings(savedAssistantSettings);
                  }}
                disabled={!anyDirty || namingState.busy || saving}
                title="Revert"
              >
                <RotateCcw size={12} />
                Revert
              </Button>
              <Button variant="primary"
                onClick={handleSave}
                disabled={!anyDirty || cannotSave}
                title={saving ? 'Saving settings' : 'Save settings'}
              >
                <Save size={12} />
                {saving ? 'Saving...' : 'Save'}
              </Button>
            </div>
          </div>}
        </div>
      </div>

      {/* Nested DirectoryBrowser */}
      {showBrowser && (
        <DirectoryBrowser
          host="local"
          initialPath={defaultPath || undefined}
          onSelect={handleBrowseSelect}
          onCancel={() => setShowBrowser(false)}
        />
      )}
    </>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────

const overlayStyle = {
  position: 'fixed',
  inset: 0,
  background: 'var(--overlay-scrim-heavy)',
  backdropFilter: 'blur(4px)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  zIndex: 999,
  animation: 'fadeIn 0.15s ease-out',
};

const panelStyle = {
  width: 880,
  maxWidth: '90vw',
  height: '80vh',
  background: 'var(--bg-sidebar)',
  borderRadius: 12,
  border: '1px solid var(--border)',
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden',
  boxShadow: '0 24px 48px rgba(0,0,0,0.5), 0 0 0 1px rgba(110, 231, 183, 0.05)',
  animation: 'slideUp 0.2s ease-out',
};

const headerStyle = {
  padding: '14px 16px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  borderBottom: '1px solid var(--border)',
};

const headerLeftStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
};

const headerTitleStyle = {
  fontFamily: 'var(--font-mono)',
  fontWeight: 600,
  fontSize: '13px',
  letterSpacing: '0.3px',
  color: 'var(--text-primary)',
};


const contentStyle = {
  flex: 1,
  overflowY: 'auto',
  padding: '16px',
};

const hiddenPanelStyle = {
  display: 'none',
};

const tabListStyle = {
  display: 'flex',
  gap: 4,
  padding: '8px 12px 0',
  borderBottom: '1px solid var(--border)',
};

const tabStyle = {
  padding: '8px 12px',
  fontSize: '12px',
  fontFamily: 'var(--font-mono)',
  color: 'var(--text-muted)',
  borderBottom: '2px solid transparent',
  marginBottom: -1,
};

const activeTabStyle = {
  ...tabStyle,
  color: 'var(--accent)',
  borderBottom: '2px solid var(--accent)',
};

const appearanceRowStyle = {
  display: 'flex',
  gap: 4,
};

const appearanceStyle = {
  flex: 1,
  padding: '8px 12px',
  fontSize: '12px',
  fontFamily: 'var(--font-mono)',
  color: 'var(--text-muted)',
  background: 'transparent',
  border: '1px solid var(--border)',
  borderRadius: 6,
};

const appearanceActiveStyle = {
  ...appearanceStyle,
  color: 'var(--accent)',
  borderColor: 'var(--accent)',
};

const sectionStyle = {
  marginBottom: 16,
};

const sectionLabelStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  fontSize: '10px',
  fontFamily: 'var(--font-mono)',
  textTransform: 'uppercase',
  letterSpacing: '1px',
  color: 'var(--text-muted)',
  marginBottom: 12,
  paddingBottom: 8,
  borderBottom: '1px solid var(--border)',
};

const sectionDotStyle = {
  width: 4,
  height: 4,
  borderRadius: '50%',
  background: 'var(--accent)',
  flexShrink: 0,
};

const rowStyle = {
  padding: '12px 14px',
  background: 'var(--bg-surface)',
  borderRadius: 8,
  border: '1px solid var(--border)',
};

const rowHeaderStyle = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 10,
  marginBottom: 10,
};

const keyStyle = {
  fontFamily: 'var(--font-mono)',
  fontSize: '12px',
  fontWeight: 600,
  color: 'var(--accent)',
};

const descStyle = {
  fontSize: '11px',
  color: 'var(--text-muted)',
  fontFamily: 'var(--font-mono)',
};

const valueRowStyle = {
  display: 'flex',
  gap: 6,
};

const valueColumnStyle = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
};


const hintStyle = {
  fontSize: '11px',
  color: 'var(--text-muted)',
  fontFamily: 'var(--font-mono)',
  lineHeight: 1.5,
};

const inlineCodeStyle = {
  fontFamily: 'var(--font-mono)',
  fontSize: '11px',
  color: 'var(--text-secondary)',
};


const footerStyle = {
  padding: '12px 16px',
  borderTop: '1px solid var(--border)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
};

const footerLeftStyle = {
  display: 'flex',
  alignItems: 'center',
};

const unsavedStyle = {
  fontSize: '11px',
  fontFamily: 'var(--font-mono)',
  color: 'var(--warning)',
  letterSpacing: '0.2px',
};


