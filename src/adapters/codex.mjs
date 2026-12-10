import { buildAgentSummary, redactAndBound } from '../protocol.mjs';
import { requestApproval } from '../ntfy.mjs';
import { readApprovalDecision, readHookEvent, readPermissionContext } from './permission-input.mjs';

export async function handleCodexPermissionRequest(input, {
  config,
  requestApprovalImpl = requestApproval,
  onError = () => {}
} = {}) {
  if (readHookEvent(input, 'NOFAX_CODEX_EVENT') !== 'PermissionRequest') throw new Error('NOFAX_CODEX_EVENT');
  const context = readPermissionContext(input, 'NOFAX_CODEX');
  try {
    const result = await requestApprovalImpl({
      config,
      title: `Codex needs approval: ${redactAndBound(context.toolName)}`,
      message: buildAgentSummary({
        source: 'Codex',
        ...context
      })
    });
    const decision = readApprovalDecision(result);
    if (decision === 'allow') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'allow' }
        }
      };
    }
    if (decision === 'deny') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'deny', message: 'Denied remotely via Nofax.' }
        }
      };
    }
    return null;
  } catch (error) {
    onError(error);
    return null;
  }
}
