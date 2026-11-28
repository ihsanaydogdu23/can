import { defineBackend } from '@aws-amplify/backend';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import type { Function as LambdaFunction } from 'aws-cdk-lib/aws-lambda';
import { auth } from './auth/resource';
import { data } from './data/resource';
import { family } from './functions/family/resource';

/**
 * Can — backend (bölge: eu-north-1).
 * auth: e-posta + şifre (ebeveyn); tabletler eşleştirme koduyla açılan cihaz hesaplarıyla bağlanır.
 * data: aile verisi (Doc) + eşleştirme kodları (Pairing) + "family" fonksiyonu.
 */
const backend = defineBackend({ auth, data, family });

const fn = backend.family.resources.lambda as LambdaFunction;
const tables = backend.data.resources.tables;
const userPool = backend.auth.resources.userPool;

fn.addEnvironment('DOC_TABLE', tables['Doc'].tableName);
fn.addEnvironment('PAIR_TABLE', tables['Pairing'].tableName);
fn.addEnvironment('USER_POOL_ID', userPool.userPoolId);
fn.addEnvironment('MY_TABLE', tables['MyFamily'].tableName);

tables['Doc'].grantReadWriteData(fn);
tables['Pairing'].grantReadWriteData(fn);
tables['MyFamily'].grantReadWriteData(fn);

// Süresi dolan eşleştirme kodları DynamoDB TTL ile kendiliğinden silinir.
backend.data.resources.cfnResources.amplifyDynamoDbTables['Pairing'].timeToLiveAttribute = {
  attributeName: 'ttl',
  enabled: true,
};

// Ailelere uygun şifre kuralı: en az 8 karakter, harf + rakam (sembol/büyük harf zorunlu değil).
const { cfnUserPool } = backend.auth.resources.cfnResources;
cfnUserPool.policies = {
  passwordPolicy: {
    minimumLength: 8,
    requireLowercase: true,
    requireNumbers: true,
    requireSymbols: false,
    requireUppercase: false,
    temporaryPasswordValidityDays: 7,
  },
};
fn.addToRolePolicy(
  new PolicyStatement({
    actions: [
      'cognito-idp:AdminCreateUser',
      'cognito-idp:AdminSetUserPassword',
      'cognito-idp:AdminDeleteUser',
      'cognito-idp:AdminUserGlobalSignOut',
    ],
    resources: [userPool.userPoolArn],
  }),
);
