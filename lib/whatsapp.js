'use strict';

// WhatsApp phone numbers are kept as international digits (no +). Meta Cloud API
// sends `from` in this form, while admins commonly enter Ghana's local 0-prefixed form.
function normalizePhone(value) {
  let digits = String(value == null ? '' : value).replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 10 && digits.startsWith('0')) return '233' + digits.slice(1);
  if (digits.length === 9) return '233' + digits;
  return digits;
}

function phoneList(value) {
  const values = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\n\r,;]+/)
      : [];
  return [...new Set(values.map(normalizePhone).filter(phone => phone.length >= 9))];
}

function normalizeManagerMap(managers, base = {}) {
  const input = { ...(base || {}), ...(managers || {}) };
  return Object.fromEntries(['MAM', 'NKZ', 'TCH'].map(site => [site, phoneList(input[site])]));
}

function normalizeDriverSenders(rows) {
  const list = Array.isArray(rows)
    ? rows
    : rows && typeof rows === 'object'
      ? Object.entries(rows).map(([phone, detail]) => ({ phone, ...(detail || {}) }))
      : [];
  const seen = new Set();
  return list.map(row => {
    if (typeof row === 'string') row = { phone: row };
    row = row || {};
    const phone = normalizePhone(row.phone || row.number || row.mobile);
    const driver = String(row.driver || row.code || '').trim().toUpperCase();
    const site = String(row.site || '').trim().toUpperCase();
    if (!phone || phone.length < 9 || !driver || ['__PROTO__', 'CONSTRUCTOR', 'PROTOTYPE'].includes(driver) || !['MAM', 'NKZ', 'TCH'].includes(site) || seen.has(phone)) return null;
    seen.add(phone);
    return {
      phone,
      driver,
      site,
      name: String(row.name || '').trim(),
      role: String(row.role || 'driver-sales').trim(),
      truck: String(row.truck || '').trim(),
    };
  }).filter(Boolean);
}

function managerEntries(wa) {
  const managers = (wa && wa.managers) || {};
  return Object.entries(managers).flatMap(([site, value]) =>
    phoneList(value).map(phone => ({ site, phone }))
  );
}

function allAllowedNumbers(wa) {
  const values = [normalizePhone(wa && wa.ceo)];
  values.push(...managerEntries(wa).map(entry => entry.phone));
  values.push(...normalizeDriverSenders(wa && wa.driverSenders).map(row => row.phone));
  return new Set(values.filter(phone => phone && phone.length >= 9));
}

function samePhone(a, b) {
  const left = normalizePhone(a), right = normalizePhone(b);
  return !!left && !!right && left === right;
}

function siteForSender(wa, from) {
  const manager = managerEntries(wa).find(entry => samePhone(from, entry.phone));
  if (manager) return manager.site;
  const driver = normalizeDriverSenders(wa && wa.driverSenders).find(row => samePhone(from, row.phone));
  return driver ? driver.site : null;
}

function driverSenderFor(wa, from) {
  return normalizeDriverSenders(wa && wa.driverSenders).find(row => samePhone(from, row.phone)) || null;
}

module.exports = {
  normalizePhone,
  phoneList,
  normalizeManagerMap,
  normalizeDriverSenders,
  managerEntries,
  allAllowedNumbers,
  siteForSender,
  driverSenderFor,
};
