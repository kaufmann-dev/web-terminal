'use strict';

const ERROR_COPY = {
  403: ['Access denied', "You don't have permission to view this page."],
  404: ['Page not found', "This page doesn't exist. It may have been moved, or the address has a typo."],
  500: ['Something went wrong', 'An unexpected error occurred. Try again in a moment.'],
};

function errorCopy(status) {
  if (ERROR_COPY[status]) {
    return ERROR_COPY[status];
  }
  return status >= 500 ? ERROR_COPY[500] : ['Request could not be completed', 'The request was invalid.'];
}

function renderErrorPage(status, theme, {
  title = errorCopy(status)[0],
  message = errorCopy(status)[1],
  action = { label: 'Back to terminal', href: '/' },
} = {}) {
  return `<!DOCTYPE html>
<html lang="en" data-accent="teal" data-theme="${theme}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} — Terminal</title>
  <link rel="icon" href="/static/logo.svg" type="image/svg+xml">
  <link rel="manifest" href="/static/manifest.webmanifest">
  <link rel="apple-touch-icon" href="/static/apple-touch-icon.png">
  <link rel="stylesheet" href="/static/css/theme.css">
  <link rel="stylesheet" href="/static/css/style.css">
</head>
<body>
  <div id="status-bar-color" aria-hidden="true"></div>
  <main class="plain-page">
    <div class="plain-page-column">
      <span class="plain-page-logo" aria-hidden="true"></span>
      <h1>${title}</h1>
      <p>${message}</p>
      <a class="button button-primary" href="${action.href}">${action.label}</a>
    </div>
  </main>
</body>
</html>
`;
}

module.exports = { renderErrorPage };
