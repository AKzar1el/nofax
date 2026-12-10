function readHookField(input, field, errorCode, optional = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(errorCode);
  const descriptor = Object.getOwnPropertyDescriptor(input, field);
  if (!descriptor && optional && !(field in input)) return undefined;
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error(errorCode);
  return descriptor.value;
}

export function readHookEvent(input, errorCode) {
  return readHookField(input, 'hook_event_name', errorCode);
}

export function readApprovalDecision(result) {
  // Only an explicit data property can authorize a native hook decision.
  return readHookField(result, 'decision', 'NOFAX_HOOK_DECISION');
}

export function readNotificationContext(input) {
  const error = 'NOFAX_GEMINI_NOTIFICATION_CONTEXT';
  return {
    type: readHookField(input, 'notification_type', error, true),
    message: readHookField(input, 'message', error, true),
    details: readHookField(input, 'details', error, true)
  };
}

export function readPermissionContext(input, prefix) {
  // The approval title and summary must describe the same explicit input.
  // Do not invoke accessors or accept inherited approval context.
  const toolName = readHookField(input, 'tool_name', `${prefix}_TOOL`);
  // Display escapes alone do not identify a tool that a human can approve.
  if (typeof toolName !== 'string' || !toolName.isWellFormed() ||
      !toolName.replace(/[\p{Default_Ignorable_Code_Point}\p{Cc}\u2800\ufff9-\ufffb]/gu, '').trim()) {
    throw new Error(`${prefix}_TOOL`);
  }
  return {
    toolName,
    cwd: readHookField(input, 'cwd', `${prefix}_CONTEXT`, true),
    toolInput: readHookField(input, 'tool_input', `${prefix}_CONTEXT`, true)
  };
}
