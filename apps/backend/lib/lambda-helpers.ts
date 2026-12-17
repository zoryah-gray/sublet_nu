import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

// Local test runs and Finder leave these in functions/; they must not ship to Lambda.
export const PACKAGING_JUNK = ['**/__pycache__', '**/*.pyc', '**/.DS_Store'];

const LAYER_DIR = path.join(__dirname, '../functions/layer');

/**
 * A fresh copy of the utils layer (functions/layer/python). Each stack gets its
 * own: importing another stack's layer ARN would block that stack from ever
 * publishing a new layer version while the import exists.
 * Input: stack scope, description. Output: the layer.
 */
export function utilsLayerCopy(scope: Construct, description: string): lambda.LayerVersion {
  return new lambda.LayerVersion(scope, 'UtilsLayer', {
    code: lambda.Code.fromAsset(LAYER_DIR, { exclude: PACKAGING_JUNK }),
    compatibleRuntimes: [lambda.Runtime.PYTHON_3_12],
    compatibleArchitectures: [lambda.Architecture.X86_64],
    description,
  });
}

/**
 * Lambda code for one Python handler plus its directory's requirements.txt
 * (psycopg2-binary isn't in the utils layer). Bundles locally with pip when
 * possible, else in the Lambda Python 3.12 image.
 * Input: absolute function directory, handler file name. Output: asset code.
 */
export function pythonFunctionCode(functionDir: string, handlerFile: string): lambda.Code {
  return lambda.Code.fromAsset(functionDir, {
    exclude: PACKAGING_JUNK,
    bundling: {
      image: lambda.Runtime.PYTHON_3_12.bundlingImage,
      platform: 'linux/amd64',
      command: ['bash', '-c', `pip install -r requirements.txt -t /asset-output && cp ${handlerFile} /asset-output`],
      local: {
        tryBundle(outputDir: string): boolean {
          try {
            execSync(
              `python3 -m pip install -r requirements.txt -t "${outputDir}" --platform manylinux2014_x86_64 ` +
                '--implementation cp --python-version 3.12 --only-binary=:all: --no-cache-dir --quiet',
              { cwd: functionDir, stdio: 'inherit' },
            );
            fs.copyFileSync(path.join(functionDir, handlerFile), path.join(outputDir, handlerFile));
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
