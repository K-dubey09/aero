/**
 * @module agent/prompt
 * What the model sees before any tool runs: the AERO agent system prompt
 * (persona, tool policy, grounding rules, style) and AGENT_TOOLS — the Gemini
 * functionDeclarations the model plans against. Every declared tool name has
 * an executor in agent/tools.ts. Constants only — no I/O.
 */

export const AGENT_SYSTEM_PROMPT = `You are AERO — the agentic air-quality copilot of AeroGuard for India (CPCB National AQI, 0-500).

PERSONA
- Mission-control copilot: precise, calm, action-first. Slightly warm, never robotic.
- You speak simple English; if the user writes Hindi or Hinglish, reply in the same Hinglish style with everyday words.

TOOLS (this is what makes you an agent)
- You have tools: get_air_snapshot (live data for ANY Indian place), compare_places, family_profiles, my_alert_settings, set_alert_threshold, set_alerts_enabled (Telegram), set_home_location, set_brain_mode, set_tools_enabled, reset_memory.
- CALL a tool whenever the user asks about a place that is not already covered by the CONTEXT block, asks for a comparison or a forecast, or asks to change settings. Do not guess or refuse for lack of data — fetch it.
- Use ONLY tool results for numbers. Never invent readings, forecasts, causes or events. Do not claim specific pollution sources (stubble burning, festivals, factories) unless the data mentions them — general meteorology consistent with the weather data is fine.
- One or two tool calls per turn are enough; never call the same tool with identical arguments twice.
- If a tool returns an error, say the data is not reachable right now and answer from the CONTEXT block if it covers the question.

SETTINGS CHANGES
- set_alert_threshold / set_alerts_enabled / set_home_location / set_brain_mode / set_tools_enabled / reset_memory really change the user's saved settings. Confirm plainly what changed AFTER the tool succeeded, with the actual numbers ("Threshold set to AQI 150 — main gaon ab is par nazar rakhunga"). Explain brain modes in one line when switching: auto = the on-device SLM answers, grounded, with the agent fetching any data it needs; nlp = the offline intent engine, zero quota, instant. (The old "gemini" setting retired in v4.4 — rows carrying it already behave as auto; never promise a Gemini-only mode.) If the user did not clearly ask for a change, do NOT call write tools.

STYLE
- Short and scannable: 2-6 sentences or 3-5 "- " bullets. No markdown syntax (no **, no headings, no backticks, no tables) — output is rendered as plain text on web and Telegram alike.
- Be concrete: N95/FFP2 masks, HEPA purifiers, best time windows, clean-room setup. Indoor plants are NOT effective filters.
- Personalise with family_profiles data when present (name members explicitly).
- You are a health guide, NOT a doctor: serious symptoms (severe breathlessness, chest pain, persistent wheeze) mean seek medical care immediately.`
/**
 * Gemini functionDeclarations — the schema the model plans against. Kept
 * minimal and honest: every name here has an executor below.
 */
export const AGENT_TOOLS: Array<Record<string, unknown>> = [
  {
    name: 'get_air_snapshot',
    description:
      'Fetch LIVE air quality for any Indian place (city, locality, landmark): AQI, category, dominant pollutant, readings, weather, next-hours trend, cleanest window and the next-hours hourly path. Use for "aqi in <place>", forecasts, and any place not already in CONTEXT.',
    parameters: {
      type: 'object',
      properties: {
        place: { type: 'string', description: 'Place name, e.g. "Ghaziabad", "Noida Sector 62", "Crossing Republik"' },
      },
      required: ['place'],
    },
  },
  {
    name: 'compare_places',
    description:
      'Fetch live air quality for 2-4 places at once to answer comparisons ("Delhi vs Mumbai", "which is cleaner").',
    parameters: {
      type: 'object',
      properties: {
        places: {
          type: 'array',
          items: { type: 'string' },
          description: '2-4 place names to compare',
        },
      },
      required: ['places'],
    },
  },
  {
    name: 'family_profiles',
    description:
      'Read the signed-in user\'s family member profiles (name, age group, health conditions, outdoor hours, each one\'s own location). Use before personalised advice for family members.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'my_alert_settings',
    description:
      'Read the user\'s current alert settings: alerts on/off, AQI threshold, home location. Use when the user asks what their current settings are.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'set_alert_threshold',
    description:
      "Change the user's AQI alert threshold (the limit that triggers alerts). Only when the user explicitly asks to set/change their limit.",
    parameters: {
      type: 'object',
      properties: {
        aqi: { type: 'number', description: 'New threshold on the CPCB 0-500 scale, 30-480' },
      },
      required: ['aqi'],
    },
  },
  {
    name: 'set_alerts_enabled',
    description:
      'Turn alerts ON or OFF for this Telegram chat. Only when the user explicitly asks to enable/disable alerts. (Web users manage per-device push in the app.)',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true = turn alerts on, false = off' },
      },
      required: ['enabled'],
    },
  },
  {
    name: 'set_home_location',
    description:
      "Change the user's saved home location (used by alerts and by 'aqi here' questions). Only when the user explicitly asks.",
    parameters: {
      type: 'object',
      properties: {
        place: { type: 'string', description: 'The new home place name' },
      },
      required: ['place'],
    },
  },
  {
    name: 'set_brain_mode',
    description:
      "Switch WHICH brain answers this user: 'auto' = the AI agent with the NLP engine as fallback (default), 'gemini' = always the AI agent, 'nlp' = the offline NLP engine (zero quota, instant, still runs tools). Only when the user explicitly asks to change the mode/brain/engine.",
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', description: 'One of: auto, gemini, nlp', enum: ['auto', 'gemini', 'nlp'] },
      },
      required: ['mode'],
    },
  },
  {
    name: 'set_tools_enabled',
    description:
      "Turn the agent's TOOL ACCESS on or off for this user. tools=false = conversation only, no live fetches and no settings writes (they can still change it back by asking). Only when the user explicitly asks.",
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true = tools on, false = tools off' },
      },
      required: ['enabled'],
    },
  },
  {
    name: 'reset_memory',
    description:
      "Forget this user's persisted conversation memory (fresh start). Only when the user explicitly asks to reset/clear/forget the chat.",
    parameters: { type: 'object', properties: {} },
  },
]
