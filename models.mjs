export const DEFAULT_MODEL_ID = 'gemini-4-neon';
export const DEFAULT_THOUGHT_LEVEL = 'default';
export const DEFAULT_MODE_ID = 'chat';

export const GEMINI_MODELS = [
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', description: '更深入的分析' },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', description: '代码和复杂工作' },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', description: '日常帮助' },
  { id: 'gemini-auto', name: 'Gemini Auto', description: '自动根据需求调整回答' },
  { id: 'browser-default', name: 'Browser Default', description: '沿用网页当前已选模型' },
];

export const GEMINI_THOUGHT_LEVELS = [
  { id: 'default', name: 'Default', description: '沿用网页当前思考等级' },
  { id: 'low', name: 'Low', description: '低 · 快速、高效' },
  { id: 'medium', name: 'Medium', description: '中 · 深度适中' },
  { id: 'high', name: 'High', description: '高 · 超级详尽' },
];

export const GEMINI_MODES = [
  { id: 'chat', name: 'Chat', description: 'Gemini Web 对话模式' },
  { id: 'task', name: 'Task', description: 'Gemini Web 任务模式' },
];

const MODEL_IDS = new Set(GEMINI_MODELS.map(m => m.id));
const THOUGHT_IDS = new Set(GEMINI_THOUGHT_LEVELS.map(t => t.id));
const MODE_IDS = new Set(GEMINI_MODES.map(m => m.id));

export const isValidModelId = id => typeof id === 'string' && MODEL_IDS.has(id);
export const isValidThoughtLevel = id => typeof id === 'string' && THOUGHT_IDS.has(id);
export const isValidModeId = id => typeof id === 'string' && MODE_IDS.has(id);

export function createSessionState() {
  return {
    modelId: DEFAULT_MODEL_ID,
    thoughtLevel: DEFAULT_THOUGHT_LEVEL,
    mode: DEFAULT_MODE_ID,
  };
}

export function buildConfigOptions(state) {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: state.modelId,
      options: GEMINI_MODELS.map(m => ({ value: m.id, name: m.name, description: m.description })),
    },
    {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: state.thoughtLevel,
      options: GEMINI_THOUGHT_LEVELS.map(t => ({ value: t.id, name: t.name, description: t.description })),
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: state.mode,
      options: GEMINI_MODES.map(m => ({ value: m.id, name: m.name, description: m.description })),
    },
  ];
}

export function buildSessionSetup(state) {
  return {
    models: {
      currentModelId: state.modelId,
      availableModels: GEMINI_MODELS.map(m => ({ modelId: m.id, name: m.name, description: m.description })),
    },
    modes: {
      currentModeId: state.mode,
      availableModes: GEMINI_MODES.map(m => ({ id: m.id, name: m.name, description: m.description })),
    },
    configOptions: buildConfigOptions(state),
  };
}
