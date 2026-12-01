import React, { useEffect, useRef, useState } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { useToast } from '../ToastContext.jsx';
import {
  approveProposal,
  declineProposal,
  fetchCurrentConversation,
  fetchMessages,
  fetchProposals,
  parseAssistantFrame,
  startConversation,
} from '../../utils/assistantApi.js';
import { splitAssistantQuestions } from '../../utils/inputQuestions.js';
import { assistantTimeline, stampAfter } from '../../utils/assistantTimeline.js';
import QuestionsForm from '../tasks/QuestionsForm.jsx';
import './AssistantPanel.css';

export function renderMarkdown(text) { return DOMPurify.sanitize(marked.parse(text)); }

function describePayload(proposal) {
  const payload = proposal.payload ?? {};
  switch (proposal.kind) {
    case 'commit':
      return `Commit on task ${payload.taskId}${payload.worktreeId ? ` (worktree ${payload.worktreeId})` : ''} with message “${payload.message}”.`;
    case 'commit_main':
      return `Commit ${Array.isArray(payload.paths) ? payload.paths.join(', ') : ''} in Main of ${payload.repository}, on ${payload.branch}, with message “${payload.message}”.`;
    case 'push_main':
      return `Push ${payload.branch} of ${payload.repository} in Main to ${payload.remote}${payload.setUpstream ? ` and set ${payload.remote}/${payload.branch} as its upstream` : ''} (never forced).`;
    case 'merge':
      return `Merge task ${payload.taskId}${payload.worktreeId ? ` (worktree ${payload.worktreeId})` : ''} into its base branch.`;
    case 'pull_request':
      return `Push and open a pull request on remote ${payload.remote} for task ${payload.taskId}${payload.worktreeId ? ` (worktree ${payload.worktreeId})` : ''}.`;
    case 'close':
      return `Close task ${payload.taskId}${payload.worktreeId ? ` (worktree ${payload.worktreeId})` : ''} without deleting ignored files.`;
    case 'new_task':
      return `Create task “${payload.title}”${Array.isArray(payload.repositories) && payload.repositories.length ? ` in ${payload.repositories.join(', ')}` : ''}.`;
    case 'start_run':
      return `Start workflow ${payload.workflowId}${payload.taskId ? ` on task ${payload.taskId}` : payload.newTask?.title ? ` in new task “${payload.newTask.title}”` : ''}.`;
    case 'stop_run':
      return `Stop run ${shortId(payload.runId)}.`;
    case 'resume_run':
      return `Resume run ${shortId(payload.runId)}.`;
    case 'answer_run':
      return `Answer run ${shortId(payload.runId)}: “${payload.answer}”`;
    case 'continue_run':
      return `Give run ${shortId(payload.runId)} one more round at step ${payload.stepIndex + 1} (after ${payload.roundsCompleted} rounds).`;
    case 'change_team':
      return `Give run ${shortId(payload.runId)} team ${shortId(payload.teamId)}.`;
    default:
      return proposal.kind;
  }
}

const payloadBranch = proposal => proposal.payload?.branch ?? 'Main';

/** The first block of a UUID, as runs are named elsewhere in CodeDeck. */
function shortId(id) {
  return String(id).split('-')[0];
}

const RUN_PROPOSAL_KINDS = new Set(['stop_run', 'resume_run', 'answer_run', 'continue_run', 'change_team']);

function describeDoneResult(proposal) {
  const result = proposal.result ?? {};
  // A count the result does not carry is said to be unknown, never filled in as 0.
  const countOf = (value, label, unknown) => (Number.isSafeInteger(value) ? `${value} ${label}` : unknown);
  if (proposal.kind === 'commit') return `Committed (${countOf(result.commitsAhead, 'ahead', 'commits ahead unknown')}, ${countOf(result.uncommittedCount, 'uncommitted', 'uncommitted unknown')}).`;
  if (proposal.kind === 'commit_main') return `Committed ${typeof result.commit === 'string' ? result.commit.slice(0, 7) : 'in Main'} on ${result.branch ?? 'Main'} (${countOf(result.uncommittedCount, 'still uncommitted', 'uncommitted unknown')}).`;
  if (proposal.kind === 'push_main') return `Pushed ${typeof result.commit === 'string' ? result.commit.slice(0, 7) : payloadBranch(proposal)} to ${result.remote ?? 'the remote'}/${result.branch ?? ''}.`;
  if (proposal.kind === 'merge') return typeof result.mergedInto === 'string' && result.mergedInto ? `Merged into ${result.mergedInto}.` : 'Merged.';
  if (proposal.kind === 'pull_request') return result.prUrl ? `Opened ${result.prUrl}.` : 'Pull request opened.';
  if (proposal.kind === 'close') return result.taskFinished ? 'Task closed.' : 'Worktree closed.';
  if (proposal.kind === 'new_task') return result.title ? `Created task “${result.title}”.` : 'Task created.';
  if (proposal.kind === 'start_run') return result.id ? `Started run ${result.id}.` : 'Workflow run started.';
  if (RUN_PROPOSAL_KINDS.has(proposal.kind)) return result.id && result.status ? `Run ${shortId(result.id)} is now ${result.status.replaceAll('_', ' ')}.` : 'Done.';
  return 'Completed.';
}

const CODEDECK_TOOL = /^mcp__codedeck__([a-z_]+)$/;
const LABEL_LENGTH = 35;
// How close to the bottom, in pixels, still counts as reading the latest output.
const FOLLOW_MARGIN = 40;

/** A short name for a tool call: CodeDeck's own tools in words, anything else cut to fit one line. */
function toolLabel(title) {
  const own = CODEDECK_TOOL.exec(title);
  if (own) return own[1].replaceAll('_', ' ');
  return title.length > LABEL_LENGTH + 1 ? `${title.slice(0, LABEL_LENGTH)}…` : title;
}

/** A stored call's content is `<title> — <status>[ — <command>]`; its tool name is the title alone. */
function callLabel(call) {
  const name = call.toolName ?? call.content;
  return `${toolLabel(name)}${call.content.startsWith(`${name} — failed`) ? ' (failed)' : ''}`;
}

/**
 * An assistant reply. Questions it ends with are answer cards while they are the newest
 * thing said; once the owner has moved on they stay readable as plain text.
 */
function AgentReply({ message, answerable, canSend, onSend }) {
  const { text, list, questions } = splitAssistantQuestions(message.content);
  const interactive = answerable && questions !== null;
  return <div className="assistant-chat-reply">
    {text && <div className="assistant-chat-message agent" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />}
    {list !== null && !interactive && <div className="assistant-chat-message agent assistant-chat-questions-text">{list}</div>}
    {interactive && <div role="group" aria-label="The assistant needs your input" className="task-questions assistant-chat-questions">
      <QuestionsForm key={message.id} questions={questions} draftKey={`assistant:${message.id}`} canSend={canSend} onSend={onSend} />
    </div>}
  </div>;
}

/**
 * The transcript in the order things happened, proposal cards among the messages. Consecutive
 * tool calls become one entry, so the replies around them stay readable.
 */
function foldToolCalls(items) {
  const folded = [];
  for (const item of items) {
    const last = folded.at(-1);
    if (item.kind !== 'message' || item.value.role !== 'tool') folded.push(item);
    else if (last?.kind === 'tools') last.calls.push(item.value);
    else folded.push({ kind: 'tools', id: `tools-${item.value.id}`, calls: [item.value] });
  }
  return folded;
}

/**
 * The panel's status line. `activity` adds the work the agent has running behind its answer, and
 * says when it answers on its own (a background task it started finished) with no turn of ours.
 */
function chatStatusLine(status, activity, agentName) {
  if (status === 'connecting') return 'Connecting…';
  if (status !== 'ready' && status !== 'running') return 'Connection closed';
  const selfAnswering = status === 'ready' && activity.state === 'answering';
  const head = status === 'running' ? `${agentName} is working…` : selfAnswering ? `${agentName} is working on its own…` : 'Ready';
  const work = activity.background;
  if (work.length === 0) return head;
  const idle = status === 'ready' && !selfAnswering;
  const detail = work.length === 1
    ? `1 ${idle ? 'background ' : ''}${work[0].kind}${idle ? ' running' : ''}: ${work[0].description}`
    : `${work.length} background tasks: ${work.map(item => `${item.kind}: ${item.description}`).join('; ')}`;
  return `${head} · ${detail}`;
}

export default function AssistantChat({ projectName, onDecision, onSituationFlags }) {
  const [chatError, setChatError] = useState(null);
  const [conversationVersion, setConversationVersion] = useState(0);
  const [messages, setMessages] = useState([]);
  const [proposals, setProposals] = useState([]);
  const [inFlightProposalId, setInFlightProposalId] = useState(null);
  const [permissions, setPermissions] = useState([]);
  const [stream, setStream] = useState('');
  const [input, setInput] = useState('');
  const [status, setStatus] = useState('connecting');
  const [activity, setActivity] = useState({ state: 'idle', background: [] });
  const [auth, setAuth] = useState(null);
  const [activeConfig, setActiveConfig] = useState(null);
  // The socket handler is set up once, so it reads the agent's name through a ref set on ready.
  const agentNameRef = useRef('The assistant');
  const wsRef = useRef(null);
  const streamRef = useRef('');
  const transcriptRef = useRef(null);
  // Whether the owner is reading the latest output; scrolling up to read stops the follow.
  const followRef = useRef(true);
  const pendingPermissionsRef = useRef(0);
  // The newest time in the transcript. Something the socket reports without a time of its own (a
  // tool call, a permission request, a reply at turn end, a notice) happened after everything
  // seen so far, so it is placed just after it, and the next such thing just after that.
  const latestStampRef = useRef(null);
  const noteStamp = createdAt => {
    if (latestStampRef.current === null || Date.parse(createdAt) > Date.parse(latestStampRef.current)) latestStampRef.current = createdAt;
  };
  const liveStamp = () => { latestStampRef.current = stampAfter(latestStampRef.current); return latestStampRef.current; };
  const onSituationFlagsRef = useRef(onSituationFlags);
  onSituationFlagsRef.current = onSituationFlags;
  const { showToast } = useToast();

  const upsertProposal = incoming => {
    setProposals(previous => {
      const exists = previous.some(item => item.id === incoming.id);
      return exists ? previous.map(item => (item.id === incoming.id ? incoming : item)) : [...previous, incoming];
    });
  };

  useEffect(() => {
    const controller = new AbortController();
    let ws;
    setMessages([]); setProposals([]); setInFlightProposalId(null); setPermissions([]); setStream(''); streamRef.current = ''; latestStampRef.current = null;
    setChatError(null); setStatus('connecting'); setActivity({ state: 'idle', background: [] }); setAuth(null); setActiveConfig(null);
    (async () => {
      try {
        const conversation = await fetchCurrentConversation(projectName, { signal: controller.signal });
        const transcript = [];
        let page = 0;
        do {
          const result = await fetchMessages(conversation.id, { page, signal: controller.signal });
          transcript.push(...result.data);
          if (!result.page.hasNextPage) break;
          page += 1;
        } while (!controller.signal.aborted);
        const loadedProposals = [];
        let proposalPage = 0;
        do {
          const result = await fetchProposals(projectName, { conversationId: conversation.id, page: proposalPage, signal: controller.signal });
          loadedProposals.push(...result.data);
          if (!result.page.hasNextPage) break;
          proposalPage += 1;
        } while (!controller.signal.aborted);
        if (controller.signal.aborted) return;
        noteStamp(conversation.createdAt);
        for (const item of [...transcript, ...loadedProposals]) noteStamp(item.createdAt);
        setMessages(transcript);
        setProposals(loadedProposals);
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${protocol}//${window.location.host}/ws/assistant?project=${encodeURIComponent(projectName)}`);
        wsRef.current = ws;
        ws.onmessage = event => {
          let frame;
          try { frame = parseAssistantFrame(event.data); }
          catch (failure) { setChatError(`Invalid assistant socket message: ${failure.message}`); setStatus(previous => previous === 'running' ? 'ready' : previous); return; }
          if (frame.type === 'ready') { agentNameRef.current = frame.agentName; setActiveConfig({ agentName: frame.agentName, provider: frame.provider, model: frame.model, effort: frame.effort, mode: frame.mode, fullPermissions: frame.fullPermissions }); setActivity(frame.activity); setStatus(frame.turnRunning ? 'running' : 'ready'); return; }
          if (frame.type === 'activity') { setActivity(frame.activity); return; }
          if (frame.type === 'auth') { setAuth(frame); return; }
          if (frame.type === 'proposal') { noteStamp(frame.proposal.createdAt); upsertProposal(frame.proposal); return; }
          if (frame.type === 'situation') { onSituationFlagsRef.current?.(frame.flags); return; }
          if (frame.type === 'notice') { const createdAt = liveStamp(); setMessages(previous => [...previous, { id: frame.messageId, role: 'notice', content: frame.message, createdAt }]); return; }
          if (frame.type === 'message') { noteStamp(frame.message.createdAt); setMessages(previous => previous.some(item => item.id === frame.message.id) ? previous : [...previous, frame.message]); return; }
          if (frame.type === 'update') {
            const update = frame.update;
            if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
              streamRef.current += update.content.text;
              setStream(streamRef.current);
            }
            if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
              const createdAt = update.sessionUpdate === 'tool_call' ? liveStamp() : null;
              setMessages(previous => {
                const existing = previous.find(item => item.toolCallId === update.toolCallId);
                if (existing) return previous.map(item => item.toolCallId === update.toolCallId ? { ...item, content: update.title ?? item.content } : item);
                if (update.sessionUpdate === 'tool_call') return [...previous, { id: `tool-${update.toolCallId}`, toolCallId: update.toolCallId, role: 'tool', content: update.title, toolName: update.title, createdAt }];
                return previous;
              });
            }
            return;
          }
          if (frame.type === 'permission_request') { const createdAt = liveStamp(); setPermissions(previous => [...previous, { ...frame, choice: null, createdAt }]); return; }
          // The agent carries on by itself once the owner has decided its proposals.
          if (frame.type === 'turn_start') { streamRef.current = ''; setStream(''); setChatError(null); setStatus('running'); return; }
          if (frame.type === 'turn_end') {
            const content = streamRef.current;
            const createdAt = liveStamp();
            if (content && frame.messageId !== null) setMessages(previous => [...previous, { id: frame.messageId, role: 'agent', content, createdAt }]);
            // A permission request the turn ended without is no longer answerable.
            setPermissions(previous => previous.filter(item => item.choice !== null));
            streamRef.current = ''; setStream(''); setStatus('ready'); return;
          }
          if (frame.type === 'spawn_error') { setChatError(`Assistant: ${frame.message}`); setStatus('error'); return; }
          if (frame.type === 'agent_exit') { setChatError(`${agentNameRef.current} exited (${frame.code === null ? `signal ${frame.signal}` : `code ${frame.code}`}). ${frame.stderrTail}`); setStatus('ended'); return; }
          if (frame.type === 'error') {
            setChatError(frame.message);
            // An error raised mid-turn leaves the turn and its streamed answer alone; turn_end finishes them.
            if (!frame.turnRunning) { streamRef.current = ''; setStream(''); setStatus(previous => (previous === 'running' ? 'ready' : previous)); }
          }
        };
        ws.onclose = () => { if (!controller.signal.aborted) { setStatus(previous => previous === 'error' ? previous : 'ended'); setChatError(previous => previous || 'Assistant connection closed.'); } };
      } catch (failure) { if (!controller.signal.aborted) { setChatError(failure.message); setStatus('error'); } }
    })();
    return () => { controller.abort(); ws?.close(); if (wsRef.current === ws) wsRef.current = null; };
  }, [projectName, conversationVersion]);

  /** Sends one owner message; false when the assistant is not ready to take it. */
  const sendPrompt = text => {
    if (status !== 'ready' || wsRef.current?.readyState !== 1 || !text || text.length > 20000) return false;
    wsRef.current.send(JSON.stringify({ type: 'prompt', text }));
    setChatError(null); setStatus('running');
    return true;
  };
  const send = () => { if (sendPrompt(input.trim())) setInput(''); };
  const respond = (requestId, option) => {
    if (wsRef.current?.readyState !== 1) { showToast({ type: 'error', message: 'Assistant connection closed.' }); return; }
    wsRef.current.send(JSON.stringify({ type: 'permission_response', requestId, outcome: { outcome: 'selected', optionId: option.optionId } }));
    setPermissions(previous => previous.map(item => item.requestId === requestId ? { ...item, choice: option.name } : item));
  };
  const handleProposalDecision = async (proposal, action) => {
    if (inFlightProposalId !== null) return;
    setInFlightProposalId(proposal.id);
    try {
      const updated = action === 'approve' ? await approveProposal(proposal.id) : await declineProposal(proposal.id);
      upsertProposal(updated);
      showToast({
        type: 'success',
        message: action === 'approve' ? describeDoneResult(updated) : 'Proposal declined.',
      });
      onDecision?.();
    } catch (failure) {
      if (failure?.proposal) {
        upsertProposal(failure.proposal);
        onDecision?.();
      }
      showToast({ type: 'error', message: failure.message });
    } finally {
      setInFlightProposalId(null);
    }
  };
  const newConversation = async () => {
    const pendingCount = proposals.filter(item => item.state === 'pending').length;
    if (pendingCount > 0 && !window.confirm(`Start a new conversation? ${pendingCount} pending ${pendingCount === 1 ? 'proposal' : 'proposals'} will expire.`)) {
      return;
    }
    try { await startConversation(projectName); showToast({ type: 'success', message: 'New conversation started.' }); setConversationVersion(value => value + 1); }
    catch (failure) { showToast({ type: 'error', message: failure.message }); }
  };

  // Only the newest reply's questions can still be answered: anything the owner said after moves past them.
  const lastSpoken = messages.filter(message => message.role === 'agent' || message.role === 'owner').at(-1);
  const answerableId = lastSpoken?.role === 'agent' && !stream ? lastSpoken.id : null;
  const pendingPermissions = permissions.filter(item => !item.choice).length;
  useEffect(() => {
    const transcript = transcriptRef.current;
    // A new permission request waits on the owner, so it is shown even when they scrolled up.
    const asked = pendingPermissions > pendingPermissionsRef.current;
    pendingPermissionsRef.current = pendingPermissions;
    if (!transcript || !(followRef.current || asked)) return;
    transcript.scrollTop = transcript.scrollHeight;
    followRef.current = true;
  }, [messages, stream, permissions, proposals, pendingPermissions]);
  const onTranscriptScroll = event => {
    const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
    followRef.current = scrollHeight - scrollTop - clientHeight <= FOLLOW_MARGIN;
  };

  const renderProposal = proposal => {
    const busy = inFlightProposalId === proposal.id;
    return <div className={`assistant-proposal-card state-${proposal.state}`} key={proposal.id}>
      <div className="assistant-proposal-summary"><strong>{proposal.summary}</strong></div>
      <p className="assistant-proposal-reason">{proposal.reason}</p>
      <p className="assistant-proposal-detail">{describePayload(proposal)}</p>
      {proposal.state === 'pending' && <div className="assistant-proposal-actions">
        <button type="button" disabled={busy || inFlightProposalId !== null} onClick={() => handleProposalDecision(proposal, 'approve')}>Approve</button>
        <button type="button" disabled={busy || inFlightProposalId !== null} onClick={() => handleProposalDecision(proposal, 'decline')}>Decline</button>
        {busy && <span className="assistant-proposal-working" role="status">Working…</span>}
      </div>}
      {proposal.state === 'approved' && <p className="assistant-proposal-outcome">Working…</p>}
      {proposal.state === 'done' && <p className="assistant-proposal-outcome done">Done — {describeDoneResult(proposal)}</p>}
      {proposal.state === 'declined' && <p className="assistant-proposal-outcome muted">Declined</p>}
      {proposal.state === 'expired' && <p className="assistant-proposal-outcome muted">Expired</p>}
      {proposal.state === 'failed' && <div className="assistant-proposal-outcome failed">
        <p>Failed — {proposal.result?.message ?? 'Proposal failed.'}</p>
        {Array.isArray(proposal.result?.reasons) && proposal.result.reasons.length > 0 && <ul>
          {proposal.result.reasons.map((item, idx) => <li key={`${item.code ?? idx}`}>{item.message ?? item.code}</li>)}
        </ul>}
        {Array.isArray(proposal.result?.conflicts) && proposal.result.conflicts.length > 0 && <p>Conflicts: {proposal.result.conflicts.join(', ')}</p>}
      </div>}
    </div>;
  };

  return <section className="assistant-chat" aria-label="Assistant chat">
      <div className="assistant-chat-heading"><h2>Chat</h2><span>{[auth?.state === 'authenticated' ? auth.label ? `Signed in: ${auth.label}` : 'Signed in' : auth?.state === 'unauthenticated' ? 'Not signed in' : null, activeConfig && `${activeConfig.agentName} · ${activeConfig.model ?? 'CLI default model'} · ${activeConfig.effort ?? 'CLI default effort'}${activeConfig.fullPermissions ? ` · Full permissions (${activeConfig.mode})` : ''}`].filter(Boolean).join(' · ')}</span><button type="button" onClick={newConversation}>New conversation</button></div>
      <div className="assistant-chat-transcript" aria-live="polite" ref={transcriptRef} onScroll={onTranscriptScroll}>
        {foldToolCalls(assistantTimeline(messages, [
          ...proposals.map(value => ({ kind: 'proposal', value })),
          ...permissions.map(value => ({ kind: 'permission', value })),
        ])).map(item => {
          if (item.kind === 'tools') return <details className="assistant-chat-tools" key={item.id}>
              <summary>{`Used ${item.calls.length} ${item.calls.length === 1 ? 'tool' : 'tools'}: ${item.calls.map(callLabel).join(', ')}`}</summary>
              <ul>{item.calls.map(call => <li key={call.id}>{call.content}</li>)}</ul>
            </details>;
          if (item.kind === 'proposal') return renderProposal(item.value);
          if (item.kind === 'permission') {
            const permission = item.value;
            return <div className="assistant-chat-permission" key={`permission-${permission.requestId}`}>Permission: {permission.toolCall.title}{permission.choice ? <span>Answered: {permission.choice}</span> : permission.options.map(option => <button type="button" key={option.optionId} onClick={() => respond(permission.requestId, option)}>{option.name}</button>)}</div>;
          }
          const message = item.value;
          return message.role === 'notice'
            ? <div className="assistant-chat-notice" key={message.id}>{message.content}</div>
            : message.role === 'agent'
              ? <AgentReply key={message.id} message={message} answerable={message.id === answerableId} canSend={status === 'ready'} onSend={sendPrompt} />
              : <div className={`assistant-chat-message ${message.role}`} key={message.id} dangerouslySetInnerHTML={{ __html: renderMarkdown(message.content) }} />;
        })}
        {stream && <div className="assistant-chat-message agent" dangerouslySetInnerHTML={{ __html: renderMarkdown(splitAssistantQuestions(stream).text) }} />}
      </div>
      {chatError && <p role="alert" className="assistant-panel-error">{chatError}</p>}
      <p className="assistant-chat-status">{chatStatusLine(status, activity, activeConfig?.agentName ?? 'The assistant')}</p>
      <div className="assistant-chat-compose">
        <textarea aria-label="Message the assistant" value={input} disabled={status !== 'ready'} onChange={event => setInput(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(); } }} />
        {status === 'running' ? <button type="button" onClick={() => wsRef.current?.send(JSON.stringify({ type: 'cancel' }))}>Stop</button> : <button type="button" onClick={send} disabled={status !== 'ready' || !input.trim()}>Send</button>}
      </div>
    </section>;
}
