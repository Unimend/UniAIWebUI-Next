const test=require('node:test')
const assert=require('node:assert/strict')
const {tasks,progress}=require('./today.js')

test('有三件事，初始进度为零',()=>{
  assert.equal(tasks.length,3)
  assert.equal(progress(0,tasks.length),'已完成 0 / 3')
})
test('完成一项，显示新进度',()=>assert.equal(progress(1,3),'已完成 1 / 3'))
test('全部完成后显示祝贺',()=>assert.match(progress(3,3),/全部完成/))
test('不允许错误的进度',()=>assert.throws(()=>progress(4,3),RangeError))
