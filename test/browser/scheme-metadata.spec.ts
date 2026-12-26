import { test, expect } from '@playwright/test';

test('scheme name and description save, reload and clear through settings', async ({ page, request }) => {
  const response = await request.post('/api/schemes', {
    data: { id: 'metadata-ui', label: 'Metadata example', hierarchy: 'tree' },
  });
  expect(response.ok()).toBeTruthy();
  await page.goto('/');
  await page.locator('#scheme').selectOption('metadata-ui');
  await page.getByRole('button', { name: 'Scheme settings', exact: true }).click();
  const dialog = page.locator('#scheme-dialog');
  await dialog.getByLabel('Scheme name').fill('Renamed scheme');
  await dialog.getByLabel('Description', { exact: true }).fill('A description with <markup> & punctuation.');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.locator('#scheme option:checked')).toHaveText('Renamed scheme');
  await page.reload();
  await page.locator('#scheme').selectOption('metadata-ui');
  await page.getByRole('button', { name: 'Scheme settings', exact: true }).click();
  await expect(dialog.getByLabel('Scheme name')).toHaveValue('Renamed scheme');
  await expect(dialog.getByLabel('Description', { exact: true })).toHaveValue('A description with <markup> & punctuation.');
  await dialog.getByLabel('Description', { exact: true }).fill('');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await page.getByRole('button', { name: 'Scheme settings', exact: true }).click();
  await expect(dialog.getByLabel('Description', { exact: true })).toHaveValue('');
});

test('settings show the address patterns of a rebased scheme, and nothing for another', async ({ page, request }) => {
  for (const id of ['addressed-ui', 'unaddressed-ui'])
    expect((await request.post('/api/schemes', { data: { id, label: id, hierarchy: 'tree' } })).ok()).toBeTruthy();
  // Only the command line sets the patterns, so add them to what the server answers.
  await page.route('**/api/state*', async route => {
    const response = await route.fetch(), state = await response.json();
    for (const scheme of state.schemes) if (scheme.id === 'addressed-ui')
      scheme.iris = { term: 'https://id.example.org/v/{slug}', set: 'https://id.example.org/v/collections/{slug}' };
    await route.fulfill({ response, json: state });
  });
  await page.goto('/');
  const dialog = page.locator('#scheme-dialog'), addresses = page.locator('#scheme-iris');
  await page.locator('#scheme').selectOption('addressed-ui');
  await page.getByRole('button', { name: 'Scheme settings', exact: true }).click();
  await expect(addresses).toContainText('https://id.example.org/v/{slug}');
  await expect(addresses).toContainText('https://id.example.org/v/collections/{slug}');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.locator('#scheme').selectOption('unaddressed-ui');
  await page.getByRole('button', { name: 'Scheme settings', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(addresses).toBeHidden();
});

test('a signed-in owner makes a rebased scheme’s addresses permanent; others see the setting locked', async ({ page, request }) => {
  for (const id of ['publish-ui', 'unrebased-ui'])
    expect((await request.post('/api/schemes', { data: { id, label: id, hierarchy: 'tree' } })).ok()).toBeTruthy();
  const set = await request.post('/api/sets', { data: { set: { scheme: 'publish-ui', slug: 'core', label: 'Core' }, expectedVersion: (await (await request.get('/api/state')).json()).version } });
  expect(set.ok()).toBeTruthy();
  // The test server has no Access sign-in and no command line, so stand in for both.
  let via = 'access', published = false;
  await page.route('**/api/viewer', async route => { const response = await route.fetch(); await route.fulfill({ response, json: { ...await response.json(), via } }); });
  await page.route('**/api/state*', async route => {
    const response = await route.fetch(), state = await response.json();
    for (const scheme of state.schemes) if (scheme.id === 'publish-ui')
      Object.assign(scheme, { iris: { term: 'https://id.example.org/p/{slug}', set: 'https://id.example.org/p/collections/{slug}' }, ...(published ? { published } : {}) });
    await route.fulfill({ response, json: state });
  });
  const sent: Record<string, unknown>[] = [];
  await page.route('**/api/schemes/publish-ui', async route => {
    sent.push(route.request().postDataJSON()); published = sent.at(-1)!.published === true || published;
    await route.fulfill({ json: { scheme: {}, version: 0 } });
  });
  const dialog = page.locator('#scheme-dialog'), addresses = dialog.locator('#scheme-published');
  const open = async (id: string) => { await page.locator('#scheme').selectOption(id); await page.getByRole('button', { name: 'Scheme settings', exact: true }).click(); };
  const close = () => dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.goto('/');
  await open('unrebased-ui');
  await expect(addresses).toBeDisabled();
  await expect(dialog).toContainText('Give the scheme its addresses first');
  await close();
  await open('publish-ui');
  await expect(dialog.locator('#scheme-iris')).toContainText('until the scheme is rebased again');
  await expect(dialog.locator('#scheme-published-rebase')).toBeHidden();
  await addresses.selectOption('on');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect(sent.map(body => body.published)).toEqual([true]);
  await expect(page.locator('#scheme-kind')).toContainText('PUBLISHED');
  // Saving something else leaves the setting out, so callers who may not change it can still save.
  await open('publish-ui');
  await expect(addresses).toHaveValue('on');
  await expect(dialog.locator('#scheme-iris-rebase')).toBeHidden();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect('published' in sent[1]).toBe(false);
  await page.goto('/sets?scheme=publish-ui');
  await expect(page.locator('#set-title')).toHaveText('Core');
  await expect(page.locator('#delete-set')).toBeHidden();
  via = 'lan';
  await page.goto('/');
  await open('publish-ui');
  await expect(addresses).toBeDisabled();
  await expect(dialog.locator('#scheme-published-note')).toBeVisible();
});
