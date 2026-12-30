const tasks=['打开我的第一个项目','运行一次自动测试','给小网页换个颜色']

function progress(done,total){
  if(!Number.isSafeInteger(total)||!Number.isSafeInteger(done)||done<0||done>total||total<1)throw new RangeError('进度无效')
  return done===total?'全部完成，今天辛苦了！':'已完成 '+done+' / '+total
}

function start(){
  const list=document.querySelector('ol')
  const meter=document.querySelector('progress')
  document.getElementById('date').textContent=new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric',weekday:'short'}).format(new Date())
  const buttons=tasks.map((title,i)=>{
    const row=document.createElement('li')
    const button=document.createElement('button')
    const input=document.createElement('input')
    button.setAttribute('aria-pressed','false')
    button.setAttribute('aria-label','完成第'+(i+1)+'项')
    button.addEventListener('click',()=>{
      const done=button.getAttribute('aria-pressed')==='false'
      button.setAttribute('aria-pressed',String(done))
      button.setAttribute('aria-label',(done?'撤销':'完成')+'第'+(i+1)+'项')
      update()
    })
    input.value=title
    input.maxLength=40
    input.setAttribute('aria-label','第'+(i+1)+'项内容')
    input.addEventListener('change',()=>{input.value=input.value.trim()||title})
    input.addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing)input.blur()})
    row.append(button,input)
    list.append(row)
    return button
  })
  function update(){
    meter.max=tasks.length
    meter.value=buttons.filter(b=>b.getAttribute('aria-pressed')==='true').length
    document.getElementById('status').textContent=progress(meter.value,tasks.length)
  }
  document.getElementById('reset').addEventListener('click',()=>{
    for(const button of buttons)if(button.getAttribute('aria-pressed')==='true')button.click()
  })
  update()
}
if(typeof document!=='undefined')start()
if(typeof module!=='undefined')module.exports={tasks,progress}
