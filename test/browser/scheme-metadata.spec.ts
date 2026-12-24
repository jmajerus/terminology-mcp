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
