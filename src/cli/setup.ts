import { execFileSync } from 'node:child_process';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import {
  DEFAULT_ENV_FILE_PATH,
  defaultConfigureTailscaleServe,
  defaultDetectTailscaleStatus,
  defaultVerifyGeminiConfig,
  defaultVerifyTelegramToken,
  runSetupWizard,
  type PromptOptions,
} from './setup-wizard.js';

function parseArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

async function promptTerminal(
  _key: string,
  label: string,
  options: PromptOptions = {},
): Promise<string> {
  const defaultHint = options.defaultValue ? ` [${options.defaultValue}]` : '';
  const questionText = `${label}${defaultHint}: `;

  if (options.secret && process.stdin.isTTY) {
    let muted = false;
    const mutableStdout = new Writable({
      write(chunk, encoding, callback) {
        if (!muted) {
          process.stdout.write(chunk, encoding);
        }
        callback();
      },
    });

    const rl = readline.createInterface({
      input: process.stdin,
      output: mutableStdout,
      terminal: true,
    });

    return await new Promise<string>((resolve) => {
      process.stdout.write(questionText);
      muted = true;
      rl.question('', (answer) => {
        muted = false;
        process.stdout.write('\n');
        rl.close();
        resolve(answer);
      });
    });
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return await new Promise<string>((resolve) => {
    rl.question(questionText, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

function tryChownRootNia(envFilePath: string): void {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function' || process.getuid() !== 0) {
    return;
  }
  try {
    execFileSync('chown', ['root:nia', envFilePath], { stdio: 'ignore' });
  } catch {
    process.stderr.write(
      `Note: could not chown root:nia on ${envFilePath} (ensure group "nia" exists and run: sudo chown root:nia ${envFilePath})\n`,
    );
  }
}

async function main(): Promise<void> {
  const envFilePath =
    parseArgValue(process.argv.slice(2), '--env-file') ??
    process.env.NIA_ENV_FILE ??
    DEFAULT_ENV_FILE_PATH;

  const result = await runSetupWizard({
    envFilePath,
    ports: {
      prompt: promptTerminal,
      write: (line) => process.stdout.write(`${line}\n`),
      writeError: (line) => process.stderr.write(`${line}\n`),
      detectTailscaleStatus: defaultDetectTailscaleStatus,
      verifyTelegramToken: defaultVerifyTelegramToken,
      verifyGeminiConfig: defaultVerifyGeminiConfig,
      configureTailscaleServe: defaultConfigureTailscaleServe,
    },
  });

  if (!result.ok) {
    process.exit(1);
  }

  if (result.envFilePath) {
    tryChownRootNia(result.envFilePath);
  }
}

void main();
