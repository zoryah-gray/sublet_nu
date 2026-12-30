import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

// Named on purpose, not NODEJS_LATEST, so a CDK update never changes the runtime. Keep in step with .nvmrc, the Dockerfile, engines.node and the esbuild target in api-stack.ts (test/runtime-constants.test.ts checks all of them).
export const NODE_LAMBDA_RUNTIME = lambda.Runtime.NODEJS_26_X;

// Local test runs and Finder leave these in functions/; they must not ship.
export const PACKAGING_JUNK = ['**/__pycache__', '**/*.pyc', '**/.DS_Store'];

// The layer zip must have python/ at its root (Lambda extracts it to /opt/python), so the asset is its parent.
const LAYER_DIR = path.join(__dirname, '../functions/helpers');

/**
 * A fresh copy of the utils layer (functions/helpers/python). Each stack gets its own: importing another stack's layer ARN would block that stack from ever publishing a new version.
 * Input: `scope` (Construct), `description` (string)
 * Returns: `lambda.LayerVersion`
 */
export function utilsLayerCopy(scope: Construct, description: string): lambda.LayerVersion {
  return new lambda.LayerVersion(scope, 'UtilsLayer', {
    // Only python/ ships: the other folders under helpers/ belong to other runtimes.
    code: lambda.Code.fromAsset(LAYER_DIR, { exclude: ['*', '!python', '!python/**', ...PACKAGING_JUNK] }),
    compatibleRuntimes: [lambda.Runtime.PYTHON_3_12],
    compatibleArchitectures: [lambda.Architecture.X86_64],
    description,
  });
}

/**
 * Lambda code for a directory's Python handlers plus its requirements.txt (psycopg2-binary isn't in the utils layer). Bundles with local pip when possible, else in the Lambda Python 3.12 image.
 * Input: `functionDir` (string, absolute), `handlerFiles` (string[]), `exclude` (string[], source files that don't affect the asset)
 * Returns: `lambda.Code`
 */
export function pythonFunctionCode(functionDir: string, handlerFiles: string[], exclude: string[] = []): lambda.Code {
  return lambda.Code.fromAsset(functionDir, {
    exclude: [...exclude, ...PACKAGING_JUNK],
    bundling: {
      image: lambda.Runtime.PYTHON_3_12.bundlingImage,
      platform: 'linux/amd64',
      command: ['bash', '-c', `pip install -r requirements.txt -t /asset-output && cp ${handlerFiles.join(' ')} /asset-output`],
      local: {
        tryBundle(outputDir: string): boolean {
          try {
            execSync(
              `python3 -m pip install -r requirements.txt -t "${outputDir}" --platform manylinux2014_x86_64 ` +
                '--implementation cp --python-version 3.12 --only-binary=:all: --no-cache-dir --quiet',
              { cwd: functionDir, stdio: 'inherit' },
            );
            for (const file of handlerFiles) fs.copyFileSync(path.join(functionDir, file), path.join(outputDir, file));
            return true;
          } catch {
            return false;
          }
        },
      },
    },
  });
}

/**
 * A Lambda's log group. Retention is always explicit because CloudWatch's default is never-expire (.claude/docs/cost-guardrails.md); deleted with its stack.
 * Input: `scope` (Construct), `id` (string), `retention` (logs.RetentionDays, default one week)
 * Returns: `logs.LogGroup`
 */
export function functionLogGroup(
  scope: Construct,
  id: string,
  retention: logs.RetentionDays = logs.RetentionDays.ONE_WEEK,
): logs.LogGroup {
  return new logs.LogGroup(scope, id, { retention, removalPolicy: cdk.RemovalPolicy.DESTROY });
}
