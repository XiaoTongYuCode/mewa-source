import { loginChatgptPlan, chatgptPlanStatus, listChatgptPlanModels, logoutChatgptPlan } from '../server/chatgpt-plan.js';

const action = process.argv[2] ?? 'status';
const path = process.env.MEWA_CHATGPT_PLAN_PROFILE?.trim() || undefined;
const controller = new AbortController();
const cancel = () => controller.abort();
process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
try {
  if (action === 'login') console.log(JSON.stringify(await loginChatgptPlan({ path, signal: controller.signal, onReady: url => console.log(`Open this local sign-in page: ${url}`) })));
  else if (action === 'models') console.log(JSON.stringify(await listChatgptPlanModels(path), null, 2));
  else if (action === 'status') console.log(JSON.stringify(await chatgptPlanStatus(path), null, 2));
  else if (action === 'logout') console.log(JSON.stringify(await logoutChatgptPlan(path), null, 2));
  else throw new Error('Use login, status, models, or logout');
} catch (error) {
  // Token validation errors contain no remote response or credentials.
  console.error(error instanceof Error ? error.message : 'ChatGPT operation failed');
  process.exitCode = 1;
} finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
