/**
 * Mentor Chat & Setup Evaluation Persistence
 *
 * Stores and retrieves chat history and setup evaluations
 * per user in the Strapi database using the plugin::users-permissions.user
 * extended fields.
 */

/**
 * Save the current chat messages array
 */
export async function saveChatMessages(
  strapi: any,
  userId: number,
  messages: Array<{ role: string; text: string }>
): Promise<void> {
  try {
    await strapi.db.query('plugin::users-permissions.user').update({
      where: { id: userId },
      data: { mentor_chat_messages: JSON.stringify(messages) },
    });
  } catch (err: any) {
    strapi.log.warn('[ChatStorage] Failed to save chat messages:', err.message);
  }
}

/**
 * Load saved chat messages
 */
export async function loadChatMessages(
  strapi: any,
  userId: number
): Promise<Array<{ role: string; text: string }>> {
  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });

    if (user?.mentor_chat_messages) {
      const parsed = JSON.parse(user.mentor_chat_messages);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err: any) {
    strapi.log.warn('[ChatStorage] Failed to load chat messages:', err.message);
  }
  return [];
}

/**
 * Save setup evaluations
 */
export async function saveSetupEvaluations(
  strapi: any,
  userId: number,
  setups: any[]
): Promise<void> {
  try {
    await strapi.db.query('plugin::users-permissions.user').update({
      where: { id: userId },
      data: { mentor_setup_evaluations: JSON.stringify(setups) },
    });
  } catch (err: any) {
    strapi.log.warn('[ChatStorage] Failed to save setups:', err.message);
  }
}

/**
 * Load saved setup evaluations
 */
export async function loadSetupEvaluations(
  strapi: any,
  userId: number
): Promise<any[]> {
  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });

    if (user?.mentor_setup_evaluations) {
      const parsed = JSON.parse(user.mentor_setup_evaluations);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err: any) {
    strapi.log.warn('[ChatStorage] Failed to load setups:', err.message);
  }
  return [];
}

/**
 * Delete (clear) all setup evaluations for a user
 */
export async function deleteSetupEvaluations(
  strapi: any,
  userId: number
): Promise<void> {
  try {
    await strapi.db.query('plugin::users-permissions.user').update({
      where: { id: userId },
      data: { mentor_setup_evaluations: JSON.stringify([]) },
    });
  } catch (err: any) {
    strapi.log.warn('[ChatStorage] Failed to delete setup evaluations:', err.message);
  }
}

// ============================================================
// AI REASONING LOGS (Phase 0 & Phase 3 LLM reasoning)
// ============================================================

export interface AiReasoningEntry {
  id: string;
  userId: number;
  phase: 'phase0' | 'phase3';
  type: 'zone_validation' | 'llm_confirmed' | 'llm_rejected';
  pair: string;
  timeframe?: string;
  strategyName?: string;
  direction?: string | null;
  confidence?: number;
  overallScore?: number;
  styleDetected?: string;
  summary?: string;
  zones?: any[];
  reasoning: string;
  thinkingSteps?: ThinkingStep[];
  timestamp: number;
}

export interface ThinkingStep {
  step: string;
  label: string;
  content: string;
  conclusion: string;
}

/**
 * Save AI reasoning logs for a user
 */
export async function saveAiReasoningLogs(
  strapi: any,
  userId: number,
  logs: AiReasoningEntry[]
): Promise<void> {
  try {
    await strapi.db.query('plugin::users-permissions.user').update({
      where: { id: userId },
      data: { ai_reasoning_logs: JSON.stringify(logs) },
    });
  } catch (err: any) {
    strapi.log.warn('[ChatStorage] Failed to save AI reasoning logs:', err.message);
  }
}

/**
 * Load AI reasoning logs for a user
 */
export async function loadAiReasoningLogs(
  strapi: any,
  userId: number
): Promise<AiReasoningEntry[]> {
  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });

    if (user?.ai_reasoning_logs) {
      const parsed = JSON.parse(user.ai_reasoning_logs);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err: any) {
    strapi.log.warn('[ChatStorage] Failed to load AI reasoning logs:', err.message);
  }
  return [];
}

/**
 * Delete (clear) all AI reasoning logs for a user
 */
export async function deleteAiReasoningLogs(
  strapi: any,
  userId: number
): Promise<void> {
  try {
    await strapi.db.query('plugin::users-permissions.user').update({
      where: { id: userId },
      data: { ai_reasoning_logs: JSON.stringify([]) },
    });
  } catch (err: any) {
    strapi.log.warn('[ChatStorage] Failed to delete AI reasoning logs:', err.message);
  }
}
