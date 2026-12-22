import { runFlow } from './lib/flow.ts';

const args = process.argv.slice(2);
if (!args.length || args.includes('--help')) {
  console.info(`pnpm flow <feature> <action>
  init <run> <worktree-prefix> <agent> [model] [effort]
  status
  dispatch <ticket> [brief-name] [--agent A] [--model M] [--effort E]
    (or dispatch <ticket,ticket> [--agent A] [--model M] [--effort E])
  final-fix <brief-name> [--agent A] [--model M] [--effort E]
    (then pass ticket \`final-fix\` to the steps below)
  accept <ticket> <sha>
  review <ticket> [--agent A] [--model M] [--effort E]
  record <ticket> standards|spec pass|block
  resolve-conflict <ticket> [brief-name] [--agent A] [--model M] [--effort E]
  integrate <ticket> [--merge]
  rollback <ticket>
  cleanup`);
} else {
  try {
    console.info(JSON.stringify(await runFlow(process.cwd(), args), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
