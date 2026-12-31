import { parsed } from '../adapters/result.js';
import { demand } from '../guard.js';

// Only fixed labels reach the pane. Even tool names can contain user-controlled text.
function toolLabel(name) {
  switch (name) {
    case 'Read': case 'read': case 'view_file': return 'Reading a file';
    case 'Write': case 'write': case 'write_file': return 'Writing a file';
    case 'Edit': case 'edit': case 'apply_patch': return 'Editing a file';
    case 'Glob': case 'glob': case 'Grep': case 'grep': return 'Searching files';
    case 'Bash': case 'bash': case 'shell': case 'run_command': return 'Running a command';
    default: return null;
  }
}

function assistantLabel(content) {
  if (!Array.isArray(content)) return null;
  const tool = content.find(block => block?.type === 'tool_use');
  if (tool) return toolLabel(tool.name);
  return content.some(block => block?.type === 'text' && typeof block.text === 'string') ? 'Agent message' : null;
}

/** Translate one CLI stdout line. Non-event lines have no display representation. */
export function activityLine(line) {
  demand(typeof line === 'string', 'activityLine: line must be a string');
  const event = parsed(line);
  switch (event?.event) {
    case 'init': return typeof event.conversation_id === 'string' ? 'Session started' : null;
    case 'step_update': {
      const step = event.step_update;
      if (step?.step_type === 'tool' && step.state === 'ACTIVE') return toolLabel(step.tool_name);
      return step?.step_type === 'agent_response' && step.state === 'DONE' && typeof step.text_delta === 'string'
        ? 'Agent message' : null;
    }
    case 'result':
      if (event.result?.status === 'SUCCESS') return 'Turn finished';
      return event.result?.status === 'ERROR' ? 'Turn failed' : null;
  }
  switch (event?.type) {
    case 'tool_call': {
      if (event.subtype !== 'started') return null;
      const call = event.tool_call;
      if (call?.shellToolCall) return 'Running a command';
      if (call?.writeToolCall) return 'Writing a file';
      if (call?.readToolCall) return 'Reading a file';
      return toolLabel(call?.function?.name);
    }
    case 'system': return event.subtype === 'init' ? 'Session started' : null;
    case 'assistant': return assistantLabel(event.message?.content);
    case 'result':
      if (typeof event.is_error !== 'boolean' || typeof event.subtype !== 'string') return null;
      return !event.is_error && event.subtype === 'success' ? 'Turn finished' : 'Turn failed';
    case 'turn.started': return 'Turn started';
    case 'item.started': return event.item?.type === 'command_execution' ? 'Running a command' : null;
    case 'item.completed':
      switch (event.item?.type) {
        case 'command_execution':
          if (!Number.isSafeInteger(event.item.exit_code)) return null;
          return event.item.exit_code === 0 ? 'Command finished' : 'Command failed';
        case 'file_change': return 'File operation finished';
        case 'agent_message': return typeof event.item.text === 'string' ? 'Agent message' : null;
        default: return null;
      }
    case 'turn.completed': return 'Turn finished';
    case 'turn.failed': return 'Turn failed';
    case 'step_start': return 'Step started';
    case 'tool_use': return toolLabel(event.part?.tool);
    case 'text': return typeof event.part?.text === 'string' ? 'Agent message' : null;
    case 'step_finish': return 'Step finished';
    default: return null;
  }
}
