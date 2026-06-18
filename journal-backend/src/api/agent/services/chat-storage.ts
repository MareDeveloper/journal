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
