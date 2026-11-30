import type { SessionNotification } from '@agentclientprotocol/sdk'
import tape from './fixtures/codebuddy-2.161.2-bash.json' with { type: 'json' }

/** Real CodeBuddy 2.161.2 ACP update sequence for exit 0 and exit 7. Session, call and trace IDs,
 * model metadata and command output are omitted. A fixed display title and call ID keep replays local. */
export async function replayCodeBuddyBash(
  exitCode: 0 | 7,
  emit: (update: SessionNotification['update']) => void,
  beforeTerminal: () => Promise<boolean>,
): Promise<void> {
  for (const frame of tape[exitCode]) {
    if (frame.status === 'completed' && !(await beforeTerminal())) return
    emit({ ...frame, toolCallId: 'bash-replay' } as SessionNotification['update'])
  }
}
