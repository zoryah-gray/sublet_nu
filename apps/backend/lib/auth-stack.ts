import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Construct } from 'constructs';
import { DB_NAME } from './data-stack';
import { functionLogGroup, PACKAGING_JUNK } from './lambda-helpers';

export type DeployEnvironment = 'dev' | 'prod';

export interface AuthStackProps extends cdk.StackProps {
  environment: DeployEnvironment;
  vpc: ec2.IVpc;
  dbInstance: rds.DatabaseInstance;
}

// Postgres role the provisioning Lambda logs in as. Created once by the bootstrap
// stack (lib/one-time-stacks/bootstrap-migrator-role-stack.ts); its users grant comes from a migration.
export const DB_IAM_USER = 'app_user';


// Cognito only accepts plain http for localhost. Both point at the frontend's
// callback Route Handler, which exchanges the code for tokens and then redirects to /browse.
const APP_ORIGINS: Record<DeployEnvironment, string> = {
  dev: 'http://localhost:3000',
  prod: 'https://sublet-nu.vercel.app',
};

/**
 * The settings every app client shares: public client (no secret, so the caller must use PKCE), Google only, code grant.
 * Input: `environment` (DeployEnvironment), `userPoolClientName` (string), `refreshTokenValidity` (cdk.Duration)
 * Returns: `cognito.UserPoolClientOptions`: options for userPool.addClient
 */
function appClientOptions(environment: DeployEnvironment, userPoolClientName: string, refreshTokenValidity: cdk.Duration): cognito.UserPoolClientOptions {
  return {
    userPoolClientName,
    generateSecret: false,
    supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.GOOGLE],
    // A non-empty authFlows with every flow off leaves only ALLOW_REFRESH_TOKEN_AUTH.
    // The default would also enable SRP and custom auth, which this pool never uses.
    authFlows: { userSrp: false },
    enableTokenRevocation: true,
    preventUserExistenceErrors: true,
    // Empty, not omitted: an omitted list lets a signed-in user write every attribute, email
    // included. Google sign-in still rewrites email (the pool stays mutable); users can't.
    writeAttributes: new cognito.ClientAttributes(),
    // Explicit so the integration test can assert token exp - iat against it.
    accessTokenValidity: cdk.Duration.hours(1),
    idTokenValidity: cdk.Duration.hours(1),
    refreshTokenValidity,
    oAuth: {
      flows: {
        authorizationCodeGrant: true,
      },
      // The API requires the openid scope on every route (REQUIRED_ACCESS_SCOPE in api-stack.ts).
      scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
      callbackUrls: [`${APP_ORIGINS[environment]}/api/auth/callback/cognito`],
      logoutUrls: [`${APP_ORIGINS[environment]}/`],
    },
  };
}

/** Cognito user pool with Google as the only identity provider (Authorization Code + PKCE) and its triggers: PreSignUp (domain gate), PostConfirmation (creates the users row), PreTokenGeneration (email/name claims). */
export class AuthStack extends cdk.Stack {
  readonly utilsLayer: lambda.ILayerVersion;
  // Read by MonitoringStack for alarms and log metric filters.
  readonly provisionUserFn: lambda.Function;
  readonly provisionUserLogGroup: logs.LogGroup;
  readonly preTokenGenerationFn: lambda.Function;
  readonly userPool: cognito.UserPool;
  readonly userPoolClient: cognito.UserPoolClient;
  readonly apiTestClient?: cognito.UserPoolClient;
  // Every app client whose tokens the API accepts. A client added later must be added here or the API answers 401.
  readonly audienceClientIds: string[];

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);
    const { environment, vpc, dbInstance } = props;

    cdk.Tags.of(this).add('Project', 'SubletNU');

    this.utilsLayer = new lambda.LayerVersion(this, 'UtilsLayer', {
      // The directory containing python/, so Lambda extracts it to /opt/python.
      code: lambda.Code.fromAsset(path.join(__dirname, '../functions/layer'), { exclude: PACKAGING_JUNK }),
      compatibleRuntimes: [lambda.Runtime.PYTHON_3_12],
      compatibleArchitectures: [lambda.Architecture.X86_64],
      description: 'SubletNU shared Python helpers (DB connection, derived fields)',
    });

    const authDir = path.join(__dirname, '../functions/auth');

    // Standard library only, so no bundling: the zip holds just this one file.
    const authDomainCode = lambda.Code.fromAsset(authDir, {
      exclude: ['*', '!pre_sign_up.py'],
    });

    // Standard library only, like AuthDomainFn: the zip holds just this one file.
    const preTokenGenerationCode = lambda.Code.fromAsset(authDir, {
      exclude: ['*', '!pre_token_generation.py'],
    });

    // Bundled with requirements.txt (psycopg2-binary). Local pip with --platform
    // fetches Lambda's x86_64 manylinux wheels without Docker; Docker is the fallback.
    const provisionUserCode = lambda.Code.fromAsset(authDir, {
      exclude: ['pre_sign_up.py', 'pre_token_generation.py', ...PACKAGING_JUNK],
      bundling: {
        image: lambda.Runtime.PYTHON_3_12.bundlingImage,
        platform: 'linux/amd64',
        command: ['bash', '-c', 'pip install -r requirements.txt -t /asset-output && cp post_confirmation.py /asset-output'],
        local: {
          tryBundle(outputDir: string): boolean {
            try {
              execSync(
                `python3 -m pip install -r requirements.txt -t "${outputDir}" --platform manylinux2014_x86_64 ` +
                  '--implementation cp --python-version 3.12 --only-binary=:all: --no-cache-dir --quiet',
                { cwd: authDir, stdio: 'inherit' },
              );
              fs.copyFileSync(path.join(authDir, 'post_confirmation.py'), path.join(outputDir, 'post_confirmation.py'));
              return true;
            } catch {
              return false;
            }
          },
        },
      },
    });

    const authDomainFn = new lambda.Function(this, 'AuthDomainFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.X86_64,
      handler: 'pre_sign_up.lambda_handler',
      code: authDomainCode,
      timeout: cdk.Duration.seconds(3),
      environment: {
        ENVIRONMENT: environment,
      },
      logGroup: functionLogGroup(this, 'AuthDomainFnLogs'),
    });

    // Outside the VPC and off the database: it only copies attributes into the access token.
    // Runs on every sign-in and token refresh; Cognito abandons it after 5 s.
    const preTokenGenerationFn = this.preTokenGenerationFn = new lambda.Function(this, 'PreTokenGenerationFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.X86_64,
      handler: 'pre_token_generation.lambda_handler',
      code: preTokenGenerationCode,
      timeout: cdk.Duration.seconds(3),
      logGroup: functionLogGroup(this, 'PreTokenGenerationFnLogs'),
    });

    // In the VPC because RDS is only reachable there. Outbound is limited to
    // the DB rule below; nothing else is needed (the IAM token is signed locally).
    this.provisionUserLogGroup = functionLogGroup(this, 'ProvisionUserFnLogs');

    const provisionUserFn = new lambda.Function(this, 'ProvisionUserFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.X86_64,
      handler: 'post_confirmation.lambda_handler',
      code: provisionUserCode,
      layers: [this.utilsLayer],
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      allowAllOutbound: false,
      // Lambda CPU scales with memory; the cold connect (imports, TLS, IAM token) is CPU-bound.
      memorySize: 1024,
      // Cognito abandons a trigger after 5 s regardless of the Lambda timeout.
      timeout: cdk.Duration.seconds(5),
      environment: {
        DB_HOST: dbInstance.dbInstanceEndpointAddress,
        DB_PORT: dbInstance.dbInstanceEndpointPort,
        DB_USER: DB_IAM_USER,
        DB_NAME: DB_NAME,
        // Cognito's 5 s covers init (~0.4 s cold), token signing and the insert, so the connection gets at most 4 s; 3 s timed out on a cold connect.
        DB_CONNECT_TIMEOUT: '4',
      },
      logGroup: this.provisionUserLogGroup,
    });
    this.provisionUserFn = provisionUserFn;

    // SG-to-SG: DB ingress on 5432 from this function's security group only.
    // allowTo (not dbInstance.connections.allowFrom) so the rule lives in this
    // stack; allowFrom puts it in DataStack and creates a cross-stack cycle.
    provisionUserFn.connections.allowTo(dbInstance, ec2.Port.tcp(5432), 'ProvisionUserFn to Postgres');

    provisionUserFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['rds-db:connect'],
      resources: [`arn:aws:rds-db:${this.region}:${this.account}:dbuser:${dbInstance.instanceResourceId}/${DB_IAM_USER}`],
    }));

    // New logical ID (was 'UserPool'): Cognito rejects changing an existing pool's
    // standard-attribute mutability, so the email change needs a replacement pool.
    const userPool = this.userPool = new cognito.UserPool(this, 'UserPoolV2', {
      userPoolName: `subletnu-user-pool-${environment}`,
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: {
        email: { required: true, mutable: true },
      },
      lambdaTriggers: {
        preSignUp: authDomainFn,
        postConfirmation: provisionUserFn,
      },
      // Access-token customization (event V2_0) needs Essentials or Plus. Essentials is the
      // cheapest plan that has it: free up to 10,000 MAU. Explicit so a CDK default change can't move it.
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      // No passwords exist (Google only), so there's nothing to recover.
      accountRecovery: cognito.AccountRecovery.NONE,
      // The pool maps every users.cognito_sub; deleting it orphans every account.
      deletionProtection: environment === 'prod',
    });

    // Adds email and name to the ACCESS token (the API's session resolution needs them).
    // V2_0 is the event version that can customize access tokens.
    userPool.addTrigger(cognito.UserPoolOperation.PRE_TOKEN_GENERATION_CONFIG, preTokenGenerationFn, cognito.LambdaVersion.V2_0);

    const userPoolDomain = userPool.addDomain('HostedDomain', {
      cognitoDomain: {
        domainPrefix: `subletnu-${environment}-26612`,
      },
    });

    // Google Auth secrets via dynamic references, resolved at deploy time; never in the template.
    const googleClientId = ssm.StringParameter.valueForStringParameter(this, '/subletnu/google-client-id');
    const googleClientSecret = cdk.SecretValue.secretsManager('subletnu/google-client-secret', {
      jsonField: 'GoogleClientSecret',
    });

    const googleProvider = new cognito.UserPoolIdentityProviderGoogle(this, 'Google', {
      userPool,
      clientId: googleClientId,
      clientSecretValue: googleClientSecret,
      // profile is what makes Google return name / given_name / family_name.
      scopes: ['openid', 'email', 'profile'],
      // Mapped attributes land in the ID-token cookie (4 KB limit); update
      // apps/frontend/__tests__/auth/token-size.test.ts when adding one or a group.
      attributeMapping: {
        email: cognito.ProviderAttribute.GOOGLE_EMAIL,
        emailVerified: cognito.ProviderAttribute.GOOGLE_EMAIL_VERIFIED,
        fullname: cognito.ProviderAttribute.GOOGLE_NAME,
        givenName: cognito.ProviderAttribute.GOOGLE_GIVEN_NAME,
        familyName: cognito.ProviderAttribute.GOOGLE_FAMILY_NAME,
      },
    });

    // Students re-login after 5 days; the frontend session cookies use the same max-age.
    const client = this.userPoolClient = userPool.addClient('WebClient', appClientOptions(environment, `subletnu-client-${environment}`, cdk.Duration.days(5)));
    // The client can't list GOOGLE until the provider exists.
    client.node.addDependency(googleProvider);

    // dev only: the CI live API test refreshes this client's token. Its 30-day refresh token is a long-lived credential
    // for a real account, so it never exists in prod.
    if (environment === 'dev') {
      this.apiTestClient = userPool.addClient('ApiTestClient', appClientOptions(environment, `subletnu-api-test-${environment}`, cdk.Duration.days(30)));
      this.apiTestClient.node.addDependency(googleProvider);
      new cdk.CfnOutput(this, 'ApiTestClientId', { value: this.apiTestClient.userPoolClientId });
    }

    this.audienceClientIds = [client.userPoolClientId, ...(this.apiTestClient ? [this.apiTestClient.userPoolClientId] : [])];

    new cdk.CfnOutput(this, 'CognitoDomainUrl', { value: userPoolDomain.baseUrl() });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: client.userPoolClientId });
  }
}
