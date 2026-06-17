/* 语音文本解析为账单 - Vercel Serverless 接口  →  POST /api/ai/parse */
'use strict';

const {
  callDeepSeek,
  buildParseMessages,
  extractJson,
  normalizeParsedBill
} = require('../../lib/deepseek');
const { sendError, ensurePost } = require('../_helper');

/** 兜底日期：YYYY-MM-DD（服务器本地时区） */
function serverToday() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + m + '-' + day;
}

module.exports = async function handler(req, res) {
  if (!ensurePost(req, res)) return;
  try {
    const text = (req.body && req.body.text || '').toString().trim();
    if (!text) {
      return res.status(400).json({ code: 1, message: '语音内容不能为空' });
    }
    // 客户端日期用于解析"今天/昨天"等相对表达；缺省时用服务器日期兜底
    const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
    const clientToday = (req.body && req.body.today || '').toString().trim();
    const todayStr = DATE_PATTERN.test(clientToday) ? clientToday : serverToday();

    const raw = await callDeepSeek(buildParseMessages(text, todayStr));
    const bill = normalizeParsedBill(extractJson(raw), todayStr);

    res.status(200).json({ code: 0, message: 'success', data: { bill: bill, text: text } });
  } catch (e) {
    sendError(res, e);
  }
};
