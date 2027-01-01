export function notFoundHandler(req, res) {
  res.status(404).json({ success: false, message: 'API endpoint topilmadi' });
}

export function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  const status = error.status || 500;
  const response = { success: false, message: status === 500 ? 'Ichki server xatoligi' : error.message };
  if (process.env.NODE_ENV !== 'production' && status !== 500) response.details = error.details;
  console.error('[API_ERROR]', { method: req.method, path: req.path, status });
  res.status(status).json(response);
}
