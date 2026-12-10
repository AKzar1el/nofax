import { buildAgentSummary, redactAndBound } from '../protocol.mjs';
import { requestApproval, sendNotification } from '../ntfy.mjs';
import { readApprovalDecision, readHookEvent, readNotificationContext, readPermissionContext } from './permission-input.mjs';

export async function handleGeminiNotification(input, {
  config,
  sendNotificationImpl = sendNotification
} = {}) {
  if (readHookEvent(input, 'NOFAX_GEMINI_EVENT') !== 'Notification') throw new Error('NOFAX_GEMINI_EVENT');
  const context = readNotificationContext(input);
  const type = typeof context.type === 'string' && context.type
    ? context.type
    : 'Notification';
  await sendNotificationImpl({
    config,
    title: `Gemini CLI: ${redactAndBound(type)}`,
    message: buildAgentSummary({
      source: 'Gemini CLI',
      message: typeof context.message === 'string' ? context.message : 'Gemini CLI needs attention.',
      toolInput: context.details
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
  const event = readHookEvent(input, 'NOFAX_GEMINI_EVENT');
  if (event === 'Notification') {
    try {
      return await handleGeminiNotification(input, { config, sendNotificationImpl });
    } catch (error) {
      onError(error);
      return {};
    }
  }
  if (event !== 'BeforeTool') throw new Error('NOFAX_GEMINI_EVENT');
  const context = readPermissionContext(input, 'NOFAX_GEMINI');

  try {
    const result = await requestApprovalImpl({
      config,
      title: `Gemini CLI needs approval: ${redactAndBound(context.toolName)}`,
      message: buildAgentSummary({
        source: 'Gemini CLI',
        ...context
      })
    });
    const decision = readApprovalDecision(result);
    if (decision === 'allow') return { decision: 'allow' };
    if (decision === 'deny') {
      return { decision: 'deny', reason: 'Denied remotely via Nofax.' };
    }
    return { decision: 'ask' };
  } catch (error) {
    onError(error);
    return { decision: 'ask' };
  }
}
