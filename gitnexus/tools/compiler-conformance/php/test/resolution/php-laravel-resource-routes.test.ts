import { bundledParseWorker } from '../../../bundled-worker.mjs';
import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

describe('Laravel resource routes in the bundled PHP worker', () => {
  const controller = 'app/Http/Controllers/PhotoController.php';
  const all = ['index', 'create', 'store', 'show', 'edit', 'update', 'destroy'];
  const photos = "'photos', Photos::class";
  // CALLS edges are unique per route file and target. Separate files keep one
  // declaration from supplying a missing edge for another.
  const cases: [string, string, string[]][] = [
    ['scalars', `Route::resource(${photos})->only('index', 'show')`, ['index', 'show']],
    ['array-first', `Route::resource(${photos})->only(['index'], 'show')`, ['index']],
    [
      'combined',
      `Route::resource(${photos}, ['except' => ['destroy']])->only('index', 'destroy')`,
      ['index'],
    ],
    [
      'keyed',
      `Route::resource(${photos})->only(methods: [0 => 'index', 1 => 'edit', '1' => 'show'])`,
      ['index', 'show'],
    ],
    [
      'named',
      `Route::resource(options: ['only' => /* allowed */ ['edit']], name: 'photos', controller: Photos::class)`,
      ['edit'],
    ],
    ['api-override', `Route::apiResource(${photos})->only('create')`, ['create']],
    [
      'api-exclusions',
      `Route::apiResource(${photos}, ['except' => ['destroy']])->except('update')`,
      ['index', 'store', 'show'],
    ],
    ['computed', `Route::resource(${photos}, ['only' => ['index'], $key => ['show']])`, all],
    ['unpacked', `Route::resource(${photos}, ['except' => ['destroy'], ...$options])`, all],
    [
      'restored',
      `Route::resource(${photos}, ['only' => ['index'], ...$options])->only('show')`,
      ['show'],
    ],
    ['empty', `Route::resource(${photos})->only([])`, []],
  ];

  const files: Record<string, string> = {
    [controller]: String.raw`<?php
namespace App\Http\Controllers;
class PhotoController {
    public function index() {}
    public function create() {}
    public function store() {}
    public function show() {}
    public function edit() {}
    public function update() {}
    public function destroy() {}
}`,
  };
  for (const [file, declaration] of cases) {
    files[`routes/${file}.php`] = String.raw`<?php
use App\Http\Controllers\PhotoController as Photos;
${declaration};`;
  }
  const result = useFixture('php-laravel-resources', files, {
    workerPoolSize: 1,
    parseWorkerUrl: bundledParseWorker,
  });

  it.each(cases)(
    'links the exact controller methods for routes/%s.php',
    (file, _route, expected) => {
      const calls = getRelationships(result(), 'CALLS').filter(
        (edge) =>
          edge.rel.reason === 'laravel-route' && edge.sourceFilePath === `routes/${file}.php`,
      );
      expect(calls.map((edge) => edge.target).sort()).toEqual([...expected].sort());
      for (const edge of calls) {
        expect(edge.targetLabel).toBe('Method');
        expect(edge.targetFilePath).toBe(controller);
      }
    },
  );
});
