import { buildAgentSummary, redactAndBound } from '../protocol.mjs';
import { requestApproval, sendNotification } from '../ntfy.mjs';

export async function handleGeminiNotification(input, {
  config,
  sendNotificationImpl = sendNotification
} = {}) {
  if (!input || input.hook_event_name !== 'Notification') throw new Error('NOFAX_GEMINI_EVENT');
  const type = typeof input.notification_type === 'string' && input.notification_type
    ? input.notification_type
    : 'Notification';
  await sendNotificationImpl({
    config,
    title: `Gemini CLI: ${redactAndBound(type)}`,
    message: buildAgentSummary({
      source: 'Gemini CLI',
      message: typeof input.message === 'string' ? input.message : 'Gemini CLI needs attention.',
      toolInput: input.details
    })
  });
  return {};
}

export async function handleGeminiHook(input, {
  config,
  requestApprovalImpl = requestApproval,
  sendNotificationImpl = sendNotification,
  onError = () => {}
} = {}) {
  if (!input || typeof input.hook_event_name !== 'string') throw new Error('NOFAX_GEMINI_EVENT');
  if (input.hook_event_name === 'Notification') {
    try {
      return await handleGeminiNotification(input, { config, sendNotificationImpl });
    } catch (error) {
      onError(error);
      return {};
    }
  }
  if (input.hook_event_name !== 'BeforeTool') throw new Error('NOFAX_GEMINI_EVENT');
  if (typeof input.tool_name !== 'string' || !input.tool_name.trim() || !input.tool_name.isWellFormed()) throw new Error('NOFAX_GEMINI_TOOL');

  try {
    const result = await requestApprovalImpl({
      config,
      title: `Gemini CLI needs approval: ${redactAndBound(input.tool_name)}`,
      message: buildAgentSummary({
        source: 'Gemini CLI',
        toolName: input.tool_name,
        cwd: input.cwd,
        toolInput: input.tool_input
      })
    });
    if (result.decision === 'allow') return { decision: 'allow' };
    if (result.decision === 'deny') {
      return { decision: 'deny', reason: 'Denied remotely via Nofax.' };
    }
    return { decision: 'ask' };
  } catch (error) {
    onError(error);
    return { decision: 'ask' };
  }
}
