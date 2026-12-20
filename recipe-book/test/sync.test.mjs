// Browser tests for recipe cloud sync. Uses a local static server and a mocked
// JSONBin. The bin id and access key below are fake fixtures, not real secrets.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(import.meta.dirname, '../..');
const TEST_BIN = 'bin-test-001';
const TEST_KEY = 'key-test-001';
const CLOUD = { binId: TEST_BIN, accessKey: TEST_KEY };

function recipe(id, title, extra = {}) {
  return {
    id,
    title,
    category: 'Soups',
    servings: '4',
    time: '30 min',
    ingredients: title + ' ingredients',
    instructions: title + ' steps',
    notes: '',
    ...extra
  };
}

function sampleRecipes() {
  return [
    recipe('sample-1', 'Thai-Style Slow Cooker Pork Ribs', { category: 'Pork', servings: '4–6', time: '6–8 hours' }),
    recipe('sample-2', 'Grilled Swordfish with Lemon-Herb Butter', { category: 'Seafood', time: '20 min' }),
    recipe('sample-3', 'Grilled Skirt Steak', { category: 'Beef', time: '15 min + marinate' }),
    recipe('sample-4', 'Classic French Bread', { category: 'Baking', servings: '1 loaf', time: '3 hours' })
  ];
}

function cloudRecipes() {
  return [
    recipe('cloud-1', 'Tomato Basil Soup', { source: 'assistant', notes: 'from the bin' }),
    recipe('cloud-2', 'Chicken Noodle Soup', { source: 'assistant' }),
    recipe('cloud-3', 'Clam Chowder', { source: 'assistant' }),
    recipe('cloud-4', 'Miso Soup', { source: 'assistant' }),
    recipe('cloud-5', 'Lentil Soup', { source: 'assistant' }),
    recipe('cloud-6', 'Corn Chowder', { source: 'assistant' }),
    {
      title: 'Legacy unlabeled',
      category: 'Other',
      servings: '1',
      time: '5 min',
      ingredients: 'salt',
      instructions: 'taste',
      notes: 'no id',
      source: 'legacy'
    }
  ];
}

function startServer(root) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(root, rel.endsWith('/') || rel === '' ? rel + 'index.html' : rel);
    if (file !== root && !file.startsWith(root + path.sep)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream';
      res.writeHead(200, { 'content-type': type });
      res.end(data);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function corsHeaders(req) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, PUT, OPTIONS',
    'access-control-allow-headers': req.headers()['access-control-request-headers'] || 'X-Access-Key, Content-Type',
    'content-type': 'application/json'
  };
}

async function installBin(page, record, { failGets = false } = {}) {
  const state = {
    record: structuredClone(record),
    puts: [],
    log: [],
    gets: 0,
    sawKey: false,
    keyProblem: ''
  };
  await page.route('https://api.jsonbin.io/**', async (route) => {
    const req = route.request();
    const method = req.method();
    const headers = corsHeaders(req);
    if (method === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    const pathname = new URL(req.url()).pathname;
    if (pathname !== '/v3/b/' + TEST_BIN) {
      state.log.push(method + ' ' + pathname);
      await route.fulfill({ status: 404, headers, body: JSON.stringify({ message: 'unexpected url' }) });
      return;
    }
    const key = req.headers()['x-access-key'];
    if (key === TEST_KEY) state.sawKey = true;
    else state.keyProblem = key ? 'mismatch' : 'missing';
    if (method === 'GET') {
      state.gets += 1;
      state.log.push('GET');
      if (failGets) {
        await route.fulfill({ status: 500, headers, body: JSON.stringify({ message: 'unavailable' }) });
        return;
      }
      await route.fulfill({
        status: 200,
        headers,
        body: JSON.stringify({ record: state.record, metadata: { id: TEST_BIN } })
      });
      return;
    }
    if (method === 'PUT') {
      const body = JSON.parse(req.postData() || 'null');
      state.puts.push(body);
      state.record = body;
      state.log.push('PUT');
      await route.fulfill({
        status: 200,
        headers,
        body: JSON.stringify({ record: body, metadata: { id: TEST_BIN } })
      });
      return;
    }
    state.log.push(method);
    await route.fulfill({ status: 405, headers, body: JSON.stringify({ message: 'method' }) });
  });
  return state;
}

async function snapshot(page, state) {
  const status = await page.locator('#cloudStatus').textContent().catch(() => '');
  const message = await page.locator('#cloudMessage').textContent().catch(() => '');
  const titles = await page.locator('#recipeGrid h3').allTextContents().catch(() => []);
  return {
    status,
    message,
    titles,
    log: state.log,
    gets: state.gets,
    sawKey: state.sawKey,
    keyProblem: state.keyProblem,
    putIds: state.puts.map(body => (Array.isArray(body) ? body.map(item => (item && (item.id || item.title)) || '(empty)') : body))
  };
}

async function withPage(browser, { recipes = null, cloud = null, record = [], failGets = false, url }, fn) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.addInitScript(({ storedRecipes, storedCloud }) => {
    if (storedRecipes) localStorage.setItem('myRecipeBook', JSON.stringify(storedRecipes));
    if (storedCloud) localStorage.setItem('myRecipeBookCloud', JSON.stringify(storedCloud));
  }, {
    storedRecipes: recipes ? structuredClone(recipes) : null,
    storedCloud: cloud ? structuredClone(cloud) : null
  });
  const state = await installBin(page, record, { failGets });
  try {
    await page.goto(url);
    await fn(page, state);
    assert.deepEqual(errors, []);
  } catch (err) {
    const info = await snapshot(page, state).catch((snapErr) => ({ snapErr: String(snapErr) }));
    err.message += '\n' + JSON.stringify(info, null, 2);
    throw err;
  } finally {
    await context.close();
  }
}

async function waitForStatus(page, needle) {
  await page.waitForFunction((expected) => {
    const el = document.getElementById('cloudStatus');
    return !!el && (el.textContent || '').includes(expected);
  }, needle, { timeout: 10000 });
}

async function waitForPut(state, count) {
  const start = Date.now();
  while (state.puts.length < count) {
    if (Date.now() - start > 10000) {
      throw new Error('timed out waiting for PUT #' + count + ' (have ' + state.puts.length + ', log ' + state.log.join(',') + ')');
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

function assertKept(list, expected, label) {
  assert.ok(Array.isArray(list), label + ' is not a list');
  for (const item of expected) {
    const found = list.filter((candidate) => isDeepStrictEqual(candidate, item));
    assert.equal(found.length, 1, label + ' changed or dropped ' + (item.id || item.title));
  }
}

function assertPutsKeep(state, expected, label) {
  assert.ok(state.puts.length >= 1, label + ' did not write');
  for (const body of state.puts) {
    assertKept(body, expected, label);
    assert.equal(JSON.stringify(body).includes(TEST_KEY), false, label + ' wrote the access key into the bin');
  }
}

async function titles(page) {
  return page.locator('#recipeGrid h3').allTextContents();
}

async function run() {
  const server = await startServer(ROOT);
  const port = server.address().port;
  const url = 'http://127.0.0.1:' + port + '/recipe-book/';
  const browser = await chromium.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
  });
  const checks = [];
  async function check(name, fn) {
    process.stdout.write('• ' + name + ' ... ');
    await fn();
    console.log('ok');
    checks.push(name);
  }

  try {
    await check('categories match the 12-category list', async () => {
      await withPage(browser, { url, record: [] }, async (page) => {
        const expected = [
          'Breakfast',
          'Chicken',
          'Beef',
          'Pork',
          'Seafood',
          'Pasta',
          'Soups',
          'Salads',
          'Sides',
          'Baking',
          'Stocks & Sauces',
          'Other'
        ];
        const filter = await page.locator('#categoryFilter option').allTextContents();
        const form = await page.locator('#category option').allTextContents();
        assert.deepEqual(filter, ['All categories', ...expected]);
        assert.deepEqual(form, expected);
        assert.deepEqual(await titles(page), [
          'Thai-Style Slow Cooker Pork Ribs',
          'Grilled Swordfish with Lemon-Herb Butter',
          'Grilled Skirt Steak',
          'Classic French Bread'
        ]);
        const sampleCategories = await page.evaluate(() => {
          const stored = JSON.parse(localStorage.getItem('myRecipeBook') || '[]');
          return stored.map((recipe) => [recipe.title, recipe.category]);
        });
        assert.deepEqual(sampleCategories, [
          ['Thai-Style Slow Cooker Pork Ribs', 'Pork'],
          ['Grilled Swordfish with Lemon-Herb Butter', 'Seafood'],
          ['Grilled Skirt Steak', 'Beef'],
          ['Classic French Bread', 'Baking']
        ]);
      });
    });

    await check('fresh device with samples and saved credentials does not overwrite a richer bin', async () => {
      const cloud = cloudRecipes();
      await withPage(browser, { url, recipes: sampleRecipes(), cloud: CLOUD, record: cloud }, async (page, state) => {
        await waitForStatus(page, 'Synced');
        assert.equal(state.puts.length, 0);
        assert.deepEqual(state.record, cloud);
        assert.equal(state.sawKey, true);
        assert.equal(state.keyProblem, '');
        const shown = await titles(page);
        for (const item of cloud) {
          if (item.title) assert.ok(shown.includes(item.title), 'missing ' + item.title);
        }
        assert.equal(shown.includes('Thai-Style Slow Cooker Pork Ribs'), false);
        assert.equal(shown.includes('Classic French Bread'), false);
      });
    });

    await check('failed cloud read on open does not upload sample recipes', async () => {
      const cloud = cloudRecipes();
      await withPage(browser, { url, cloud: CLOUD, record: cloud, failGets: true }, async (page, state) => {
        await waitForStatus(page, 'Sync failed');
        assert.equal(state.puts.length, 0);
        assert.deepEqual(state.record, cloud);
        assert.equal(state.log.includes('PUT'), false);
        const shown = await titles(page);
        assert.ok(shown.includes('Thai-Style Slow Cooker Pork Ribs'));
      });
    });

    await check('saving credentials loads first and merges by id', async () => {
      const cloud = cloudRecipes();
      const local = sampleRecipes();
      local.push(recipe('cloud-1', 'OLD Tomato Basil', { notes: 'stale local copy' }));
      await withPage(browser, { url, recipes: local, record: cloud }, async (page, state) => {
        await page.click('#cloudBtn');
        await page.fill('#binId', TEST_BIN);
        await page.fill('#accessKey', TEST_KEY);
        await page.click('#saveCloudBtn');
        await waitForPut(state, 1);
        await waitForStatus(page, 'Synced');
        const message = await page.locator('#cloudMessage').textContent();
        assert.match(message, /Existing cloud recipes were kept/);
        assert.equal(state.log[0], 'GET');
        assert.ok(state.log.indexOf('PUT') > state.log.indexOf('GET'));
        for (const body of state.puts) {
          assert.equal(body.length, cloud.length + 4);
          assertKept(body, cloud, 'save');
          assert.equal(body.filter((item) => item && item.id === 'cloud-1').length, 1);
          assert.equal(body.some((item) => item && item.title === 'OLD Tomato Basil'), false);
          for (const sample of sampleRecipes()) assertKept(body, [sample], 'save local');
        }
        assert.equal(state.puts.some((body) => body.length === local.length && body.every((item, i) => item.id === local[i].id)), false);
        const shown = await titles(page);
        assert.ok(shown.includes('Tomato Basil Soup'));
        assert.ok(shown.includes('Thai-Style Slow Cooker Pork Ribs'));
        assert.equal(shown.includes('OLD Tomato Basil'), false);
      });
    });

    await check('saving credentials does not upload when the bin cannot be read', async () => {
      const cloud = cloudRecipes();
      const local = sampleRecipes();
      await withPage(browser, { url, recipes: local, record: cloud, failGets: true }, async (page, state) => {
        await page.click('#cloudBtn');
        await page.fill('#binId', TEST_BIN);
        await page.fill('#accessKey', TEST_KEY);
        await page.click('#saveCloudBtn');
        await waitForStatus(page, 'Sync failed');
        const message = await page.locator('#cloudMessage').textContent();
        assert.match(message, /Nothing was uploaded/);
        assert.equal(state.puts.length, 0);
        assert.deepEqual(state.record, cloud);
        assert.ok((await titles(page)).includes('Classic French Bread'));
      });
    });

    await check('add keeps a recipe written to the bin after the page loaded', async () => {
      const cloud = [
        recipe('a', 'Recipe A', { source: 'assistant' }),
        recipe('b', 'Recipe B', { source: 'assistant' })
      ];
      const external = recipe('ext', 'External Chowder', { source: 'assistant-script', notes: 'added outside the app' });
      await withPage(browser, { url, recipes: [cloud[0]], cloud: CLOUD, record: cloud }, async (page, state) => {
        await waitForStatus(page, 'Synced');
        assert.equal(state.puts.length, 0);
        assert.deepEqual(await titles(page), ['Recipe A', 'Recipe B']);
        state.record.push(structuredClone(external));
        const filter = await page.locator('#category option').allTextContents();
        assert.ok(filter.includes('Soups'));
        await page.click('#addBtn');
        await page.fill('#title', 'Kitchen Add');
        await page.selectOption('#category', 'Soups');
        await page.fill('#servings', '2');
        await page.fill('#time', '15 min');
        await page.fill('#ingredients', 'onion');
        await page.fill('#instructions', 'simmer');
        await page.fill('#notes', 'weeknight');
        await page.click('#recipeForm button[type="submit"]');
        await waitForPut(state, 1);
        await waitForStatus(page, 'Synced');
        assertPutsKeep(state, [cloud[0], cloud[1], external], 'add');
        const put = state.puts.at(-1);
        const added = put.filter((item) => item && item.title === 'Kitchen Add');
        assert.equal(added.length, 1);
        assert.equal(added[0].category, 'Soups');
        assert.equal(added[0].ingredients, 'onion');
        assert.equal(added[0].notes, 'weeknight');
        assert.equal(put.length, 4);
        const shown = await titles(page);
        assert.deepEqual(shown.sort(), ['External Chowder', 'Kitchen Add', 'Recipe A', 'Recipe B'].sort());
      });
    });

    await check('edit changes only the targeted recipe', async () => {
      const cloud = [
        recipe('a', 'Recipe A', { source: 'assistant', notes: 'keep me' }),
        recipe('b', 'Recipe B', { source: 'assistant' }),
        recipe('c', 'Recipe C', { source: 'assistant' })
      ];
      const legacy = cloudRecipes().at(-1);
      const external = recipe('ext', 'External Chowder', { source: 'assistant-script' });
      await withPage(browser, {
        url,
        recipes: [recipe('a', 'Stale A', { notes: 'old' })],
        cloud: CLOUD,
        record: [...cloud, legacy]
      }, async (page, state) => {
        await waitForStatus(page, 'Synced');
        state.record.push(structuredClone(external));
        await page.locator('.card', { hasText: 'Recipe A' }).click();
        await page.click('#editBtn');
        await page.fill('#title', 'Recipe A Updated');
        await page.click('#recipeForm button[type="submit"]');
        await waitForPut(state, 1);
        await waitForStatus(page, 'Synced');
        const expectedA = { ...cloud[0], title: 'Recipe A Updated' };
        for (const body of state.puts) {
          assertKept(body, [expectedA, cloud[1], cloud[2], legacy, external], 'edit');
          assert.equal(body.length, 5);
        }
        assert.ok((await titles(page)).includes('Recipe A Updated'));
        assert.ok((await titles(page)).includes('External Chowder'));
        assert.equal((await titles(page)).includes('Stale A'), false);
      });
    });

    await check('delete removes only the targeted recipe', async () => {
      const cloud = [
        recipe('a', 'Recipe A', { source: 'assistant' }),
        recipe('b', 'Recipe B', { source: 'assistant' }),
        recipe('c', 'Recipe C', { source: 'assistant' })
      ];
      const legacy = cloudRecipes().at(-1);
      const external = recipe('ext', 'External Chowder', { source: 'assistant-script' });
      await withPage(browser, { url, cloud: CLOUD, record: [...cloud, legacy] }, async (page, state) => {
        await waitForStatus(page, 'Synced');
        state.record.push(structuredClone(external));
        page.once('dialog', (dialog) => dialog.accept());
        await page.locator('.card', { hasText: 'Recipe B' }).click();
        await page.click('#deleteBtn');
        await waitForPut(state, 1);
        await waitForStatus(page, 'Synced');
        for (const body of state.puts) {
          assertKept(body, [cloud[0], cloud[2], legacy, external], 'delete');
          assert.equal(body.some((item) => item && item.id === 'b'), false);
          assert.equal(body.length, 4);
        }
        const shown = await titles(page);
        assert.equal(shown.includes('Recipe B'), false);
        assert.ok(shown.includes('Recipe A'));
        assert.ok(shown.includes('Recipe C'));
        assert.ok(shown.includes('External Chowder'));
        assert.ok(shown.includes('Legacy unlabeled'));
      });
    });

    await check('import merges by id and keeps cloud-only recipes', async () => {
      const cloud = [
        recipe('a', 'Recipe A', { source: 'assistant', notes: 'original' }),
        recipe('b', 'Recipe B', { source: 'assistant' })
      ];
      const external = recipe('ext', 'External Chowder', { source: 'assistant-script' });
      const imported = [
        recipe('a', 'Recipe A Imported', { notes: 'from file' }),
        recipe('import-1', 'Imported Bisque', { category: 'Soups', notes: 'new' })
      ];
      await withPage(browser, { url, cloud: CLOUD, record: cloud }, async (page, state) => {
        await waitForStatus(page, 'Synced');
        state.record.push(structuredClone(external));
        const dialogs = [];
        page.on('dialog', async (dialog) => {
          dialogs.push(dialog.message());
          await dialog.accept();
        });
        const chooserPromise = page.waitForEvent('filechooser');
        await page.click('#importBtn');
        const chooser = await chooserPromise;
        await chooser.setFiles({
          name: 'recipes.json',
          mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify(imported))
        });
        await waitForPut(state, 1);
        await waitForStatus(page, 'Synced');
        assert.ok(dialogs.some((message) => message.includes('merged by id')));
        const expectedA = { ...cloud[0], ...imported[0] };
        for (const body of state.puts) {
          assertKept(body, [expectedA, cloud[1], external, imported[1]], 'import');
          assert.equal(body.length, 4);
        }
      });
    });

    await check('returning to the tab refreshes a stale cloud copy without writing', async () => {
      const cloud = [
        recipe('a', 'Recipe A', { source: 'assistant' }),
        recipe('b', 'Recipe B', { source: 'assistant' })
      ];
      const external = recipe('ext', 'External Chowder', { source: 'assistant-script' });
      const context = await browser.newContext();
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (err) => errors.push(String(err)));
      await page.addInitScript((storedCloud) => {
        localStorage.setItem('myRecipeBookCloud', JSON.stringify(storedCloud));
      }, CLOUD);
      const state = await installBin(page, cloud);
      try {
        await page.goto(url);
        await waitForStatus(page, 'Synced');
        const getsAfterLoad = state.gets;
        assert.equal(state.puts.length, 0);
        state.record.push(structuredClone(external));
        await page.clock.install();
        await page.clock.fastForward(10_000);
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal(state.gets, getsAfterLoad);
        assert.equal(state.puts.length, 0);
        await page.clock.fastForward(70_000);
        await page.evaluate(() => {
          window.dispatchEvent(new Event('focus'));
        });
        const start = Date.now();
        let shown = [];
        while (!shown.includes('External Chowder')) {
          if (Date.now() - start > 10000) {
            throw new Error('cloud refresh did not pick up the external recipe; gets=' + state.gets + ' log=' + state.log.join(','));
          }
          shown = await page.evaluate(() => [...document.querySelectorAll('#recipeGrid h3')].map((el) => el.textContent));
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.equal(state.puts.length, 0);
        assert.ok(state.gets > getsAfterLoad);
        assert.deepEqual(state.record, [...cloud, external]);
        assert.deepEqual(errors, []);
      } catch (err) {
        const info = await snapshot(page, state).catch(() => ({}));
        err.message += '\n' + JSON.stringify(info, null, 2);
        throw err;
      } finally {
        await context.close();
      }
    });

    console.log('\n' + checks.length + ' tests passed');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
