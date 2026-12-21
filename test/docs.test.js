import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import { AGENT_GUIDE } from '../src/protocol.js'

// Инструкция в README и instructions MCP-сервера — один и тот же текст.
test('README содержит инструкцию для агента дословно', () => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const block = readme.split('<!-- agent-guide:start -->')[1]?.split('<!-- agent-guide:end -->')[0]
  assert.ok(block, 'в README нет маркеров agent-guide')
  const inner = block.trim().replace(/^````markdown\n/, '').replace(/\n````$/, '')
  assert.equal(inner, AGENT_GUIDE, 'обнови раздел README: node -e "import(\'./src/protocol.js\').then(m => console.log(m.AGENT_GUIDE))"')
})
