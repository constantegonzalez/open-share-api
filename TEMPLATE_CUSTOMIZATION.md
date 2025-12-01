# Share Template Customization Guide

## Overview
The shared chat HTML is a separate, customizable template file: `share-template.html`

## How It Works
- **Template File**: `share-template.html`
- **Server**: `server.js` loads this template on startup and renders it with chat data
- **Placeholders**: The template uses simple `{{PLACEHOLDER}}` syntax for dynamic content

## Available Placeholders
- `{{CHAT_TITLE}}` - The chat title (also used in `<title>` tag)
- `{{CHAT_DATA}}` - The complete chat data JSON object

## Customization Examples

### Change the Header
Edit the header section in `share-template.html`:
```html
<h1 class="text-3xl font-bold">${chatData.title || 'Shared Chat'}</h1>
<p class="text-gray-500 text-sm mt-2">Shared via Open WebUI Mirror</p>
```

### Customize Styling
- **Colors**: Modify the Tailwind classes or add custom CSS in the `<style>` section
- **Fonts**: Change the Google Fonts import or use different font families
- **Layout**: Adjust the container max-width, padding, or spacing

### Change Message Bubble Design
Edit the `renderMessage` function in the template:
```javascript
bubble.className = `max-w-[90%] sm:max-w-[85%] rounded-2xl px-5 py-4 shadow-sm ${
    isUser
        ? 'bg-[#212121] text-white'  // User messages
        : 'bg-transparent text-gray-100'  // Assistant messages
}`;
```

### Add Custom Branding
Add your logo or custom elements in the header section:
```html
<div id="app" class="w-full max-w-3xl mx-auto px-4 py-8">
    <img src="https://yoursite.com/logo.png" alt="Logo" class="mx-auto mb-4">
</div>
```

### Modify Syntax Highlighting
Change the highlight.js theme by replacing the CDN link:
```html
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css">
```

## Testing Your Changes
1. Edit `share-template.html`
2. Restart the open-share-api container:
   ```bash
   docker compose restart open-share-api
   ```
3. Reload the share page in your browser

## Technical Notes
- The template is loaded once on server startup for performance
- Changes require a server restart to take effect
- The `chatData` object contains the full Open WebUI chat structure
- You can access `chatData.messages`, `chatData.chat.messages`, or `chatData.history.messages`

## Advanced: Add More Placeholders
To add more placeholders:
1. Add `{{YOUR_PLACEHOLDER}}` in the template
2. Update the `renderSharePage()` function in `server.js`:
   ```javascript
   function renderSharePage(chatData) {
     return shareTemplate
       .replace('{{CHAT_TITLE}}', chatData.title || 'Shared Chat')
       .replace('{{CHAT_DATA}}', JSON.stringify(chatData))
       .replace('{{YOUR_PLACEHOLDER}}', 'your value');
   }
   ```
