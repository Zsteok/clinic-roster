import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditSubject, languages, localizedError, translate } from '../public/i18n.js';

test('supported languages have native names and localize display labels', () => {
  const overview = {
    'en-CA': 'Operations overview',
    'zh-Hant': '營運總覽',
    ja: '運営概要',
    de: 'Betriebsübersicht',
    fr: 'Vue d’ensemble des opérations',
    es: 'Resumen operativo',
  };
  assert.deepEqual(languages.map(({ locale }) => locale), Object.keys(overview));
  for (const { locale } of languages) assert.equal(translate(locale, 'Operations overview'), overview[locale]);
});

test('localization keeps record identifiers and interpolates validation details', () => {
  assert.equal(auditSubject('fr', 'Encounter #42'), 'Prise en charge nº 42');
  assert.equal(auditSubject('ja', 'A-101'), 'A-101');
  assert.equal(translate('de', '{count} minutes', { count: 30 }), '30 Minuten');
  assert.match(localizedError('zh-Hant', new Error('Enter a valid patient name (up to 80 characters).')), /80 字元/);
  assert.equal(localizedError('es', new TypeError('Failed to fetch')), 'No se pudo completar la solicitud.');
});
