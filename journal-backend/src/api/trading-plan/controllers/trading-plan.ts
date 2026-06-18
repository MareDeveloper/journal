import { getUserAiConfig, callLLM } from '../../agent/services/agent';

export default {
  /**
   * GET /api/trading-plan/mine
   * Returns the current user's trading plan
   */
  async getMine(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      let numericId: number;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId }
      });

      if (!dbUser) {
        return ctx.notFound('User not found');
      }

      // Return the trading_plan JSON or default empty structure
      return {
        data: dbUser.trading_plan || {
          checklistItems: [],
          tags: [],
          strategies: [],
        },
      };
    } catch (error) {
      strapi.log.error('Failed to get trading plan:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * PUT /api/trading-plan/mine
   * Saves the current user's trading plan
   * Body: { checklistItems?, tags?, strategies? }
   */
  async saveMine(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const { checklistItems, tags, strategies } = ctx.request.body;

    try {
      let numericId: number;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        numericId = userByDocId.id;
      }

      // Get existing plan and merge
      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId }
      });

      const existingPlan = dbUser?.trading_plan || {
        checklistItems: [],
        tags: [],
        strategies: [],
      };

      const updatedPlan = {
        checklistItems: checklistItems !== undefined ? checklistItems : existingPlan.checklistItems,
        tags: tags !== undefined ? tags : existingPlan.tags,
        strategies: strategies !== undefined ? strategies : existingPlan.strategies,
      };

      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: numericId },
        data: { trading_plan: updatedPlan },
      });

      return {
        ok: true,
        message: 'Trading plan saved successfully',
        data: updatedPlan,
      };
    } catch (error) {
      strapi.log.error('Failed to save trading plan:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * POST /api/trading-plan/analyze
   * Sends the user's trading plan to AI for analysis and suggestions
   */
  async analyze(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      let numericId: number;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId }
      });

      const plan = dbUser?.trading_plan || {
        checklistItems: [],
        tags: [],
        strategies: [],
      };

      // Get AI config (uses global fallback for non-owner users)
      const aiConfig = await getUserAiConfig(strapi, numericId);

      if (!aiConfig.apiKey) {
        return ctx.badRequest('AI API key not configured. Please ask the app owner to set it up in Settings.');
      }

      // Build the prompt with the user's plan data
      const checklistText = plan.checklistItems?.length
        ? plan.checklistItems.map((item, i) => `  ${i + 1}. "${item.text}"${item.checked ? ' [✓ done]' : ' [ ] pending'}`).join('\n')
        : '  (none defined)';

      const tagsText = plan.tags?.length
        ? plan.tags.map(t => `  - ${t.name || t}`).join('\n')
        : '  (none defined)';

      const strategiesText = plan.strategies?.length
        ? plan.strategies.map((s, i) => {
            let text = `  ${i + 1}. "${s.title || 'Untitled'}"`;
            if (s.description) text += `\n     Description: ${s.description}`;
            if (s.tagIds?.length && plan.tags?.length) {
              const tagNames = s.tagIds
                .map(id => plan.tags.find(t => (t.id === id || t.name === id)))
                .filter(Boolean)
                .map(t => t.name || t);
              if (tagNames.length) text += `\n     Tags: ${tagNames.join(', ')}`;
            }
            return text;
          }).join('\n')
        : '  (none defined)';

      const prompt = `You are an expert trading coach. Analyze this trader's trading plan and provide constructive suggestions for improvement.

## TRADING PLAN

### Pre-trade Checklist
${checklistText}

### Strategy Tags
${tagsText}

### Strategies & Rules
${strategiesText}

## INSTRUCTIONS
Analyze the plan and provide feedback in the following JSON format (no markdown, just JSON):
{
  "overallAssessment": "Brief overall assessment of the plan (1-2 sentences)",
  "strengths": ["List 1-3 strengths of this plan"],
  "weaknesses": ["List 1-3 areas for improvement"],
  "checklistSuggestions": ["Suggestions for improving the pre-trade checklist"],
  "strategySuggestions": ["Suggestions for improving strategies or rules"],
  "missingElements": ["Any important elements that are missing from the plan"],
  "score": 85
}

The score should be a number from 0-100 indicating the plan's completeness and quality. Be honest and constructive.`;

      // Call the LLM
      const systemPrompt = 'You are an expert trading coach. Respond only with valid JSON.';
      const rawResponse = await callLLM(aiConfig, systemPrompt, prompt);

      // Parse the JSON response
      let jsonStr = rawResponse.trim();
      const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      if (jsonMatch) jsonStr = jsonMatch[1].trim();

      const firstBrace = jsonStr.indexOf('{');
      const lastBrace = jsonStr.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace !== -1) {
        jsonStr = jsonStr.substring(firstBrace, lastBrace + 1);
      }

      let analysis;
      try {
        analysis = JSON.parse(jsonStr);
      } catch (e) {
        analysis = {
          overallAssessment: 'Analysis completed, but could not parse structured feedback.',
          strengths: [],
          weaknesses: [],
          checklistSuggestions: [],
          strategySuggestions: [],
          missingElements: [],
          score: 0,
          rawResponse: rawResponse.substring(0, 500),
        };
      }

      return { data: analysis };
    } catch (error) {
      strapi.log.error('Failed to analyze trading plan:', error);
      return ctx.internalServerError(error.message || 'AI analysis failed');
    }
  },
};
