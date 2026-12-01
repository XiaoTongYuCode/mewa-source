import type { AgentToolDefinition } from './agent-tool-types.js';

export const QUESTION_TOOL: AgentToolDefinition = { type: 'function', function: {
  name: 'ask_user_question',
  description: '需要用户选择偏好或下一步时，用消息气泡提供 2–4 个简短、互斥且可直接发送的回答。question 是完整可见正文，可先交代已核实的结果。用户仍可自由输入。此工具结束本轮，必须单独调用；不要用来索取密码、验证码或绕过专门审批。',
  parameters: { type: 'object', additionalProperties: false, required: ['question', 'options'], properties: {
    question: { type: 'string', minLength: 1, maxLength: 8000 },
    options: { type: 'array', minItems: 2, maxItems: 4, items: { type: 'string', minLength: 1, maxLength: 120 } },
  } },
} };

export function parseQuestion(input: unknown): { question: string; options: string[] } | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some(key => !['question', 'options'].includes(key)) || typeof value.question !== 'string' || !value.question.trim() || value.question.length > 8000 || !Array.isArray(value.options) || value.options.length < 2 || value.options.length > 4) return;
  if (value.options.some(option => typeof option !== 'string' || !option.trim() || option.length > 120 || /[\r\n]/.test(option))) return;
  const options = (value.options as string[]).map(option => option.trim());
  if (new Set(options).size !== options.length) return;
  return { question: value.question.trim(), options };
}
