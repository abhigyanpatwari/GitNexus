import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

describe('NestJS consumer matching after prefix and version resolution', () => {
  const result = useFixture('nest-fetch-mounts', {
    'app.ts': `
      import { Module, VersioningType } from '@nestjs/common';
      import { NestFactory } from '@nestjs/core';
      import { Cats, Users, Profile } from './controllers';
      @Module({ controllers: [Cats, Users, Profile] }) export class AppModule {}
      async function bootstrap() {
        const app = await NestFactory.create(AppModule);
        app.enableVersioning({ type: VersioningType.URI });
        app.setGlobalPrefix('api', { exclude: ['api/users/me', 'cats', 'kittens', 'cats/both'] });
        await app.listen(3000);
      }
      bootstrap();`,
    'base.ts': `
      import { Get, Version } from '@nestjs/common';
      export class Base { @Version(['1', '2']) @Get('both') legacy() {} }`,
    'controllers.ts': `
      import { Controller, Get, Post, Options, Version, VERSION_NEUTRAL } from '@nestjs/common';
      import { Base } from './base';
      @Controller(['cats', 'kittens'])
      export class Cats extends Base {
        @Version(VERSION_NEUTRAL) @Get() neutral() {}
        @Options() options() {}
        @Version('1') @Get() list() {}
        @Version('1') @Post() create() {}
        @Version('1') @Options() preflight() {}
        @Version('2') @Get('both') current() {}
      }
      @Controller('users') export class Users { @Get(':id') read() {} }
      @Controller('api/users') export class Profile { @Get('me') me() {} }`,
    'literal.ts': "fetch('/api/users/me');",
    'constant.ts': "const API = '/api'; fetch(`${API}/users/me`);",
    'create.ts':
      "const API_URL = process.env.API_URL; fetch(`${API_URL}/cats`, { method: 'POST' });",
    'read.ts': 'const API_URL = process.env.API_URL; fetch(`${API_URL}/cats`);',
    'options.ts': "import axios from 'axios'; axios.options('/kittens');",
    'preflight.ts': "import axios from 'axios'; axios.options('/v1/kittens');",
  });

  const targets = (file: string) =>
    getRelationships(result(), 'FETCHES')
      .filter((edge) => edge.sourceFilePath === file)
      .map((edge) => edge.rel.targetId);

  it('ranks the same exact route first for literal and constant-prefixed URLs', () => {
    expect(targets('literal.ts')).toEqual(['Route:GET /api/users/me']);
    expect(targets('constant.ts')).toEqual(targets('literal.ts'));
  });

  it('shadows an alias only for the methods the unversioned route accepts', () => {
    expect(targets('read.ts')).toEqual(['Route:GET /cats']);
    expect(targets('create.ts')).toEqual(['Route:POST /v1/cats']);
  });

  it('links Axios OPTIONS to the OPTIONS handler on either alias', () => {
    expect(targets('options.ts')).toEqual(['Route:OPTIONS /kittens']);
    expect(targets('preflight.ts')).toEqual(['Route:OPTIONS /v1/kittens']);
  });

  it('preserves the inherited version and gives the overlapping version to the child', () => {
    const handlers = getRelationships(result(), 'HANDLES_ROUTE')
      .filter((edge) => edge.sourceLabel === 'Method' && edge.target.endsWith('/both'))
      .map((edge) => [edge.target, edge.source])
      .sort();
    expect(handlers).toEqual([
      ['/api/v1/kittens/both', 'legacy'],
      ['/api/v2/kittens/both', 'current'],
      ['/v1/cats/both', 'legacy'],
      ['/v2/cats/both', 'current'],
    ]);
  });
});
