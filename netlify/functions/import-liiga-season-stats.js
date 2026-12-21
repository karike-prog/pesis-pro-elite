// Retired Liiga import. No database or provider calls, including bulk and retry requests.
exports.handler = async () => ({
  statusCode: 410,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify({ error: "liiga_import_retired" }),
});
