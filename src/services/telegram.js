const TELEGRAM_API = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}`;

async function telegramRequest(method, payload) {
  const response = await fetch(`${TELEGRAM_API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json();

  if (!response.ok || !data.ok) {
    throw new Error(`Telegram API error: ${data.description || response.statusText}`);
  }
  return data;
}

async function sendTelegramMessage(message, options = {}) {
  return telegramRequest("sendMessage", {
    chat_id: options.chatId || process.env.TELEGRAM_CHAT_ID,
    text: message,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(options.replyToMessageId ? { reply_to_message_id: options.replyToMessageId } : {}),
    ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
  });
}

async function editTelegramMessage(message, options = {}) {
  return telegramRequest("editMessageText", {
    chat_id: options.chatId || process.env.TELEGRAM_SIGNAL_CHAT_ID,
    message_id: options.messageId,
    text: message,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
  });
}

async function getTelegramUpdates(offset) {
  return telegramRequest("getUpdates", {
    offset,
    timeout: 20,
    allowed_updates: ["callback_query"],
  });
}

async function answerTelegramCallbackQuery(callbackQueryId) {
  return telegramRequest("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
  });
}

async function pinTelegramMessage(chatId, messageId) {
  return telegramRequest("pinChatMessage", {
    chat_id: chatId,
    message_id: messageId,
    disable_notification: true,
  });
}

function formatTelegramErrorDetail(errorMessage) {
  const detail = String(errorMessage || "Unknown error");
  const turkishText = /[çğıöşüİÇĞÖŞÜ]|\b(?:geçersiz|bulunamadı|başarısız|alınamadı|döndürmedi|yetersiz|satılacak|gönderilmedi|tamamlanamadı|kaldı)\b/i;
  const englishDetail = turkishText.test(detail)
    ? "The operation could not be completed. Check the bot logs for details."
    : detail;
  return englishDetail.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

module.exports = {
  sendTelegramMessage,
  editTelegramMessage,
  getTelegramUpdates,
  answerTelegramCallbackQuery,
  pinTelegramMessage,
  formatTelegramErrorDetail,
};
