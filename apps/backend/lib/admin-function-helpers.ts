import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';
import { execSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DB_NAME } from './data-stack';
import { functionLogGroup } from './lambda-helpers';

export const MIGRATION_FUNCTIONS_RUNTIME = lambda.Runtime.NODEJS_24_X;

const FUNCTION_DIR = path.join(__dirname, '../db/admin');
const MIGRATIONS_DIR = path.join(__dirname, '../db/migrations');
// The public RDS CA bundle the Python layer also uses for verify-full.
const CA_BUNDLE = path.join(__dirname, '../functions/helpers/python/rds-global-bundle.pem');

const SHARED_FILES = ['package.json', 'package-lock.json', 'db-connection.mjs'];

/**
 * Migration files only (node-pg-migrate's own filter skips dotfiles too).
 * Returns: `string[]`: sorted file names
 */
function migrationFiles(): string[] {
  return fs.readdirSync(MIGRATIONS_DIR).filter((name) => /^\d+_.+\.mjs$/.test(name)).sort();
}

/**
 * Hash of everything that ends up in the zip, so a changed migration or dependency always produces a new asset (the source dir alone misses db/migrations).
 * Input: `handlerFile` (string), `includeMigrations` (boolean)
 * Returns: `string`: sha256 hex
 */
function contentHash(handlerFile: string, includeMigrations: boolean): string {
  const hash = crypto.createHash('sha256');
  const files = [...SHARED_FILES, handlerFile].map((name) => path.join(FUNCTION_DIR, name));
  files.push(CA_BUNDLE);
  if (includeMigrations) files.push(...migrationFiles().map((name) => path.join(MIGRATIONS_DIR, name)));
  for (const file of files) {
    hash.update(path.basename(file));
    hash.update(fs.readFileSync(file));
  }
  return hash.digest('hex');
}

/**
 * Lambda code for a handler in db/admin: the handler, db-connection.mjs, the RDS CA bundle, production dependencies (npm ci from the lockfile) and, for the runner, a copy of db/migrations.
 * Input: `handlerFile` (string), `includeMigrations` (boolean)
 * Returns: `lambda.Code`
 */
export function migrationFunctionCode(handlerFile: string, includeMigrations: boolean): lambda.Code {
  const copyInto = (outputDir: string): void => {
    for (const name of [...SHARED_FILES, handlerFile]) {
      fs.copyFileSync(path.join(FUNCTION_DIR, name), path.join(outputDir, name));
    }
    fs.copyFileSync(CA_BUNDLE, path.join(outputDir, 'rds-global-bundle.pem'));
    if (includeMigrations) {
      fs.mkdirSync(path.join(outputDir, 'migrations'));
      for (const name of migrationFiles()) {
        fs.copyFileSync(path.join(MIGRATIONS_DIR, name), path.join(outputDir, 'migrations', name));
      }
    }
  };

  const npmCi = 'npm ci --omit=dev --ignore-scripts --no-audit --no-fund';
  // Docker fallback: same steps, with db/migrations and the CA bundle mounted in.
  const dockerCommand = [
    `cp ${[...SHARED_FILES, handlerFile].join(' ')} /asset-output/`,
    'cp /ca/rds-global-bundle.pem /asset-output/',
    includeMigrations ? 'mkdir /asset-output/migrations && cp /migrations/*_*.mjs /asset-output/migrations/' : 'true',
    `cd /asset-output && HOME=/tmp ${npmCi}`,
  ].join(' && ');

  return lambda.Code.fromAsset(FUNCTION_DIR, {
    assetHashType: cdk.AssetHashType.CUSTOM,
    assetHash: contentHash(handlerFile, includeMigrations),
    bundling: {
      image: MIGRATION_FUNCTIONS_RUNTIME.bundlingImage,
      command: ['bash', '-c', dockerCommand],
      volumes: [
        { hostPath: MIGRATIONS_DIR, containerPath: '/migrations' },
        { hostPath: path.dirname(CA_BUNDLE), containerPath: '/ca' },
      ],
      local: {
        tryBundle(outputDir: string): boolean {
          try {
            copyInto(outputDir);
            // Pure-JS dependencies only, so a local install matches Lambda's platform.
            execSync(npmCi, { cwd: outputDir, stdio: 'inherit' });
            return true;
          } catch {
            return false;
          }
        },
      },
    },
  });
}

export interface MasterSqlFunctionProps {
  /** Construct id of the function; its log group is `${functionId}Logs`. */
  functionId: string;
  /** File in db/admin, e.g. 'role-settings.mjs'; the handler is its `handler` export. */
  handlerFile: string;
  vpc: ec2.IVpc;
  dbInstance: rds.DatabaseInstance;
}

/**
 * A Lambda that logs in as the RDS master user, for one-time stacks only. Adds a Secrets Manager endpoint because the isolated subnets have no route to the API. Throws if the instance has no generated master secret.
 * Input: `scope` (Construct, the stack), `props` (MasterSqlFunctionProps)
 * Returns: `lambda.Function`
 */
export function masterSqlFunction(scope: Construct, props: MasterSqlFunctionProps): lambda.Function {
  const { functionId, handlerFile, vpc, dbInstance } = props;
  const masterSecret = dbInstance.secret;
  if (!masterSecret) throw new Error('dbInstance has no generated master secret');

  // One subnet only: halves the hourly cost; private DNS resolves VPC-wide.
  // No outbound rules: SGs are stateful, so replies to the Lambda's inbound 443
  // connection are allowed without one. The default would allow all egress.
  const secretsEndpointSg = new ec2.SecurityGroup(scope, 'SecretsManagerEndpointSg', {
    vpc,
    allowAllOutbound: false,
    description: `Secrets Manager endpoint for the one-time ${functionId}`,
  });

  const secretsEndpoint = new ec2.InterfaceVpcEndpoint(scope, 'SecretsManagerEndpoint', {
    vpc,
    service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
    subnets: { subnets: [vpc.isolatedSubnets[0]] },
    privateDnsEnabled: true,
    open: false,
    securityGroups: [secretsEndpointSg],
  });

  const fn = new lambda.Function(scope, functionId, {
    runtime: MIGRATION_FUNCTIONS_RUNTIME,
    architecture: lambda.Architecture.X86_64,
    handler: `${handlerFile.replace(/\.mjs$/, '')}.handler`,
    code: migrationFunctionCode(handlerFile, false),
    vpc,
    vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
    allowAllOutbound: false,
    memorySize: 256,
    timeout: cdk.Duration.seconds(30),
    environment: {
      DB_HOST: dbInstance.dbInstanceEndpointAddress,
      DB_PORT: dbInstance.dbInstanceEndpointPort,
      DB_NAME,
      DB_SECRET_ARN: masterSecret.secretArn,
    },
    logGroup: functionLogGroup(scope, `${functionId}Logs`),
  });

  fn.connections.allowTo(dbInstance, ec2.Port.tcp(5432), `${functionId} to Postgres`);
  fn.connections.allowTo(secretsEndpoint, ec2.Port.tcp(443), `${functionId} to Secrets Manager`);

  // Exactly one action on exactly the master secret (not grantRead, which adds DescribeSecret).
  fn.addToRolePolicy(new iam.PolicyStatement({
    actions: ['secretsmanager:GetSecretValue'],
    resources: [masterSecret.secretArn],
  }));

  return fn;
}
