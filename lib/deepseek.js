/* ===================================================================
 * DeepSeek 调用与 Prompt 构造 - 共享模块
 * 同时被 Express(server.js) 与 Vercel Serverless(api/) 复用，避免重复。
 * =================================================================== */

'use strict';

const DEEPSEEK_BASE_URL = process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com';
const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';
const REQUEST_TIMEOUT_MS = 60000; // 大模型响应超时时间

const SYSTEM_PROMPT_BASE =
  '你是「小鸡记账」App 内置的智能记账助手，名字叫小鸡。你的风格亲切、专业、简洁。' +
  '回答使用中文，重点突出，适当使用要点列表，避免长篇大论。';

/**
 * 调用 DeepSeek 对话接口。
 * @param {Array} messages OpenAI 格式的消息数组
 * @returns {Promise<string>} 模型返回的文本内容
 * @throws {Error} 当密钥缺失、网络异常或接口返回错误时抛出（带 code 字段）
 */
async function callDeepSeek(messages) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    const err = new Error('未配置 DEEPSEEK_API_KEY');
    err.code = 'NO_API_KEY';
    throw err;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const resp = await fetch(DEEPSEEK_BASE_URL + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey
      },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: messages,
        temperature: 0.7,
        stream: false
      }),
      signal: controller.signal
    });

    if (!resp.ok) {
      const text = await resp.text();
      const err = new Error('DeepSeek 接口返回错误: ' + resp.status + ' ' + text);
      err.code = 'UPSTREAM_ERROR';
      throw err;
    }

    const data = await resp.json();
    // 逐层判空，避免级联取值 NPE
    const choice = data && data.choices && data.choices[0];
    const content = choice && choice.message && choice.message.content;
    if (!content) {
      const err = new Error('DeepSeek 返回内容为空');
      err.code = 'EMPTY_RESPONSE';
      throw err;
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 将前端传来的收支数据汇总成简洁文本摘要，供大模型理解。
 * @param {Object} summary 前端组织好的收支汇总对象
 * @returns {string} 文本摘要
 */
function buildFinanceSummary(summary) {
  if (!summary || typeof summary !== 'object') return '用户暂无记账数据。';

  const lines = [];
  if (summary.month) lines.push('统计月份：' + summary.month);
  if (typeof summary.income === 'number') lines.push('本月收入：' + summary.income.toFixed(2) + ' 元');
  if (typeof summary.expense === 'number') lines.push('本月支出：' + summary.expense.toFixed(2) + ' 元');
  if (typeof summary.balance === 'number') lines.push('本月结余：' + summary.balance.toFixed(2) + ' 元');

  if (Array.isArray(summary.expenseByCategory) && summary.expenseByCategory.length > 0) {
    lines.push('支出分类明细：');
    summary.expenseByCategory.forEach(function (c) {
      lines.push('  - ' + c.name + '：' + Number(c.value).toFixed(2) + ' 元');
    });
  }

  if (Array.isArray(summary.trend) && summary.trend.length > 0) {
    lines.push('近 6 月收支趋势：');
    summary.trend.forEach(function (t) {
      lines.push('  - ' + t.month + '：收入 ' + Number(t.income).toFixed(2) +
        ' 元，支出 ' + Number(t.expense).toFixed(2) + ' 元');
    });
  }

  return lines.join('\n');
}

/** 构造「会计知识问答」消息 */
function buildChatMessages(question) {
  return [
    { role: 'system', content: SYSTEM_PROMPT_BASE + ' 本次任务：回答用户的会计、理财、记账相关知识问题。若问题与财务无关，礼貌引导回记账话题。' },
    { role: 'user', content: question }
  ];
}

/** 构造「收支建议」消息 */
function buildAdviceMessages(summary) {
  const summaryText = buildFinanceSummary(summary);
  return [
    { role: 'system', content: SYSTEM_PROMPT_BASE + ' 本次任务：根据用户的历史收支情况，给出 3-5 条具体、可执行的理财与消费建议。' },
    { role: 'user', content: '这是我的收支数据：\n' + summaryText + '\n\n请给我一些实用的理财建议。' }
  ];
}

/** 构造「健康度评价」消息 */
function buildHealthMessages(summary) {
  const summaryText = buildFinanceSummary(summary);
  return [
    { role: 'system', content: SYSTEM_PROMPT_BASE +
      ' 本次任务：评价用户的收支健康度。请先给出一个 0-100 的健康度评分和一句总评，' +
      '再从储蓄率、支出结构、收支平衡三个维度简要点评，最后给一句鼓励的话。' },
    { role: 'user', content: '这是我的收支数据：\n' + summaryText + '\n\n请评价我的收支健康度。' }
  ];
}

// ---------- 语音记账：自然语言解析 ----------

/** 支出预设分类（与前端 CATEGORIES 保持一致） */
const EXPENSE_CATEGORIES = '餐饮、交通、购物、娱乐、居住、通讯、医疗、教育、旅行、其他';
/** 收入预设分类（与前端 CATEGORIES 保持一致） */
const INCOME_CATEGORIES = '工资、兼职、理财、红包、退款、其他';

/**
 * 构造「语音文本 → 结构化账单」解析消息。
 * 要求模型只返回一个 JSON 对象，便于前端直接填表。
 * @param {string} text 语音识别得到的自然语言文本
 * @param {string} todayStr 客户端当前日期 YYYY-MM-DD，用于解析"今天/昨天"等相对表达
 * @returns {Array} OpenAI 格式消息数组
 */
function buildParseMessages(text, todayStr) {
  const systemContent =
    '你是记账助手的语义解析模块。把用户的一句话解析成一条账单。' +
    '只输出一个 JSON 对象，禁止输出任何多余文字，禁止使用 markdown 代码块。\n' +
    'JSON 字段说明：\n' +
    'type: "expense"(支出) 或 "income"(收入)，无法判断时默认 expense；\n' +
    'category: 分类名。支出优先从[' + EXPENSE_CATEGORIES + ']中选；收入优先从[' + INCOME_CATEGORIES + ']中选；' +
    '若预设都不贴切，用最贴近的简短中文词，不可为空；\n' +
    'amount: 金额数字（人民币元，正数），无法解析时为 0；\n' +
    'remark: 对消费/收入内容的简短备注，可为空字符串；\n' +
    'date: 日期，格式 YYYY-MM-DD。今天是 ' + todayStr + '，需理解"今天/昨天/前天/大前天/N天前/上周X"等相对表达并换算；无法判断时用今天。\n' +
    '示例：输入"昨天打车花了26块" → {"type":"expense","category":"交通","amount":26,"remark":"打车","date":"按今天换算出的昨天日期"}';
  return [
    { role: 'system', content: systemContent },
    { role: 'user', content: (text == null ? '' : String(text)) }
  ];
}

/**
 * 从模型返回文本中稳健地提取 JSON 对象。
 * 兼容被 ```json ``` 包裹或前后带说明文字的情况。
 * @param {string} text 模型返回文本
 * @returns {Object|null} 解析出的对象；无法解析时返回 null
 */
function extractJson(text) {
  if (!text) return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (e) {
    return null;
  }
}

/**
 * 归一化模型解析出的账单字段，保证字段类型与取值安全。
 * @param {Object} obj 模型解析出的原始对象
 * @param {string} todayStr 兜底日期 YYYY-MM-DD
 * @returns {Object} 规范化后的账单：{ type, category, amount, remark, date }
 */
function normalizeParsedBill(obj, todayStr) {
  const result = { type: 'expense', category: '', amount: 0, remark: '', date: todayStr };
  if (!obj || typeof obj !== 'object') return result;

  result.type = obj.type === 'income' ? 'income' : 'expense';
  result.category = obj.category == null ? '' : String(obj.category).trim();

  const amountNum = Number(obj.amount);
  result.amount = (isFinite(amountNum) && amountNum > 0) ? Math.round(amountNum * 100) / 100 : 0;

  result.remark = obj.remark == null ? '' : String(obj.remark).trim();

  const dateStr = obj.date == null ? '' : String(obj.date).trim();
  const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
  result.date = DATE_PATTERN.test(dateStr) ? dateStr : todayStr;

  return result;
}

module.exports = {
  callDeepSeek,
  buildFinanceSummary,
  buildChatMessages,
  buildAdviceMessages,
  buildHealthMessages,
  buildParseMessages,
  extractJson,
  normalizeParsedBill
};
