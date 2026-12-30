import { $,esc,icon } from './ui.js'

const maxBytes=4*1024*1024, maxCount=6
const documentName=/\.(?:txt|md|mdx|csv|tsv|log|json|jsonl|ya?ml|toml|ini|xml|html?|css|s[ac]ss|less|vue|svelte|[cm]?[jt]sx?|py|rb|sh|bat|ps1|sql|java|rs|go|cs|cpp|c|h|hpp|swift|kt|dart|lua|php|diff|patch|shader|hlsl|glsl|asmdef)$/i
const types={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp'}
const format=f=>f.mimeType==='text/plain'?'文本':f.mimeType.slice(6).toUpperCase()
const bytes=f=>f.size??Math.floor(f.data.length*3/4)-(f.data.endsWith('==')?2:f.data.endsWith('=')?1:0)
const units=n=>n>=1048576?(n/1048576).toFixed(1)+' MiB':n>=1024?Math.ceil(n/1024)+' KiB':n+' B'
const maxError='每次最多 6 个附件，合计 4 MiB。文本单个最多 192 KiB，合计最多 384 KiB。'
const url=f=>'data:'+f.mimeType+';base64,'+f.data
const text=f=>new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(f.data),ch=>ch.charCodeAt(0)))

function checkFile(f){
  if(!f || typeof f.name!=='string' || !f.name || f.name.length>180 || f.name.trim()!==f.name ||
     /[\/\\:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(f.name) ||
     /^(?:\.|(?:credentials?|secrets?|passwords?|auth|cookies?|id_(?:rsa|ed25519)|tokens?)(?:[._-]|$))/i.test(f.name))
    throw new Error('不能添加隐藏文件、敏感文件或带路径的附件。')
  const ext=f.name.split('.').at(-1).toLowerCase()
  const type=Object.hasOwn(types,ext)?types[ext]:documentName.test(f.name)?'text/plain':null
  if (!type || (f.mimeType && f.mimeType!==type))
    throw new Error('请选择 PNG、JPEG、WebP 图片或 UTF-8 文本、常用源码文件。')
  if(!bytes(f) || (type==='text/plain' && bytes(f)>192*1024))throw new Error('附件为空或超过大小限制。'+maxError)
  return type
}

export function checkSelection(files) {
  if(!Array.isArray(files) || files.length>maxCount)throw new Error(maxError)
  let total=0,documents=0
  for(const f of files){
    const type=checkFile(f)
    total+=bytes(f)
    if(type==='text/plain')documents+=bytes(f)
    if(total>maxBytes || documents>384*1024)throw new Error(maxError)
  }
}

function validateDraft(files) {
  if (!Array.isArray(files) || files.some(f=>typeof f?.data!=='string' || !f.data || Object.keys(f).length!==3 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(f.data) || f.data.length%4 || f.mimeType!==checkFile(f)))
    throw new Error('附件草稿无法读取，请重新选择。')
  checkSelection(files)
  return files
}

async function readOne(file){
  const mimeType=checkFile(file)
  const data=await new Promise((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>resolve(reader.result.slice(reader.result.indexOf(',')+1))
    reader.onerror=reader.onabort=()=>reject(new Error('无法读取所选附件，请重新选择。'))
    reader.readAsDataURL(file)
  })
  const f={name:file.name,mimeType,data}
  if (mimeType==='text/plain') {
    let content
    try {content=text(f)}catch{throw new Error('文本附件需使用 UTF-8 编码。')}
    if(/[\0\x01-\x08\x0e-\x1f]/.test(content))throw new Error('附件包含二进制内容，请选择纯文本。')
  } else {
    const img=new Image()
    img.src=url(f)
    try {await img.decode()}catch {throw new Error('无法打开这张图片，请检查格式。')}
    if(img.naturalWidth*img.naturalHeight>32000000 || Math.max(img.naturalWidth,img.naturalHeight)>16384)
      throw new Error('图片尺寸过大，请缩小到 3200 万像素以内。')
  }
  return f
}

function card(f,index,batch) {
  const shown=esc(f.name)
  const isDraft=!batch
  const thumb=isDraft && f.mimeType!=='text/plain'?'<img src="'+url(f)+'" alt="">':icon('file')
  return '<div class="attachment-card"><button type="button" data-file-action="preview" data-position="'+index+'" '+
    (isDraft?'':'data-batch="'+esc(batch)+'" ')+'title="'+shown+'" aria-label="预览 '+shown+'">'+thumb+
    '<span><strong>'+shown+'</strong><small>'+esc(format(f))+' · '+units(bytes(f))+'</small></span></button>'+
    (isDraft?'<button type="button" data-file-action="remove" data-position="'+index+'" aria-label="移除 '+shown+'">'+icon('close')+'</button>':'')+'</div>'
}

// No active HTML, executable URLs or full image payloads in timeline state.
export function attachmentCards(files,batch,restore=false) {
  if(!files?.length)return ''
  return '<div class="attachment-list'+(batch?' attachment-history':'')+'">'+files.map((f,i)=>card(f,i,batch)).join('')+
    (restore?'<button type="button" class="outline" data-file-action="restore" data-batch="'+esc(batch)+'">放回草稿</button>':'')+'</div>'
}

export function createAttachments({api,drafts,toast,showModal,slot,selected,batch,blocked,submitting=()=>false,recipient,resize}) {
  const input=$('attachment-picker'), add=$('add-attachment'), composer=$('composer'), tray=$('draft-attachments')
  let cached,rendered,loading=false,dragEnd,choosing
  function read(key=slot()){
    if (cached?.key===key)return cached.files
    let files=[],damaged=false
    try {files=validateDraft(JSON.parse(drafts.getItem(key+'.files') || '[]'))}
    catch {damaged=true}
    cached={key,files,damaged}
    return files
  }
  function set(key,files){
    if (files.length) drafts.setItem(key+'.files',JSON.stringify(files))
    else drafts.removeItem(key+'.files')
    cached={key,files}
    rendered=null
  }
  function clear(key,sent) {
    if (sent?.length && JSON.stringify(read(key))===JSON.stringify(sent))set(key,[])
  }
  function sync() {
    const key=slot(), files=read(key), busy=blocked()
    add.disabled=busy||loading||!!cached.damaged
    add.title=busy?'本轮结束后可添加附件':'添加图片或文件 · 支持粘贴、拖放'
    tray.hidden=!files.length && !loading && !cached.damaged
    if(cached.damaged){
      tray.innerHTML='<div class="attachment-hint">附件草稿无法读取，请移除后重新选择。<button type="button" class="outline" data-file-action="discard">移除无效附件</button></div>'
      rendered=null
      return {ready:false,loading,damaged:true}
    }
    const who=recipient()
    const caption=loading?'正在读取附件…':busy&&!submitting()?'附件保留在草稿中，不随补话发送。':
      who==='local'?'离线演练仅保存附件，不识别其内容。':'仅随本轮发送到 '+who+'，切换时不重发原件。'
    if (rendered?.files!==files || rendered?.caption!==caption) {
      tray.innerHTML=tray.hidden?'':attachmentCards(files)+'<div class="attachment-hint">'+esc(caption)+'</div>'
      rendered={files,caption}
    }
    return {ready:files.length>0&&!busy,loading}
  }
  function payload(key) {
    const files=read(key)
    if (cached.damaged)throw new Error('附件草稿无法读取，请移除后重新选择。')
    return files.length?{attachments:files}:{}
  }
  async function append(files,key=slot()) {
    if (!files.length)return
    if(loading || key!==slot() || blocked())return toast('当前无法添加附件，请在新一轮消息中再试。')
    loading=true
    resize()
    try {
      const old=read(key)
      if (cached.damaged)throw new Error('请先移除无效附件。')
      checkSelection([...old,...files])
      const items=await Promise.all(files.map(readOne))
      if(slot()!==key || blocked())throw new Error('对话或任务已变化，未添加附件。')
      set(key,validateDraft([...old,...items]))
      $('text').focus()
    } catch(e) { toast(e.message) }
    finally { loading=false;resize() }
  }
  add.onclick=()=>{choosing=slot();input.click()}
  input.onchange=()=>{const files=[...input.files];input.value='';append(files,choosing)}
  $('text').addEventListener('paste',event=>{
    const files=Array.from(event.clipboardData?.files??[])
    if(files.length){event.preventDefault();append(files)}
  })
  const dragOff=()=>composer.classList.remove('dropping-files')
  document.addEventListener('dragover',event=>{
    if(!Array.from(event.dataTransfer?.types??[]).includes('Files'))return
    event.preventDefault()
    const ok=!blocked() && !$('modal').open && !!event.target.closest?.('main')
    event.dataTransfer.dropEffect=ok?'copy':'none'
    composer.classList.toggle('dropping-files',ok)
    clearTimeout(dragEnd)
    dragEnd=setTimeout(dragOff,180)
  })
  document.addEventListener('drop',event=>{
    dragOff()
    if(!event.dataTransfer?.files?.length)return
    event.preventDefault()
    if(event.target.closest?.('main') && !$('modal').open)append([...event.dataTransfer.files])
  })
  const fetchFile=(thread,batch,position)=>api('attachment',{thread,batch,position})
  async function click(el) {
    const {fileAction,batch:id,position}=el.dataset, i=Number(position)
    const key=slot(),thread=selected()
    if(fileAction==='discard'){
      if(loading||blocked()||cached?.key!==key||!cached.damaged)return
      set(key,[])
      resize();$('text').focus()
    } else if(fileAction==='remove'){
      if (loading||blocked()) return
      set(key,read(key).filter((_,n)=>n!==i))
      resize();$('text').focus()
    } else if(fileAction==='restore') {
      const check=()=>{if (blocked()||key!==slot()||$('text').value||read(key).length||cached.damaged)
        throw new Error('请先清空当前草稿并等待本轮结束。')}
      const row=batch(id)
      if(!row?.notDispatched || loading)return
      check()
      loading=true;resize()
      try {
        const [message,...files]=await Promise.all([
          row.inputId?api('record',{thread,id:row.inputId}).then(r=>r.input):row.input,
          ...row.attachments.map((_,n)=>fetchFile(thread,id,n))])
        check()
        set(key,validateDraft(files))
        $('text').value=message
        $('text').dispatchEvent(new Event('input'))
        $('text').focus()
      }finally{loading=false;resize()}
    } else if(fileAction==='preview'){
      const value=id?await fetchFile(thread,id,i):read(key)[i]
      if(key!==slot() || !value)return
      const f=validateDraft([value])[0]
      const view=f.mimeType==='text/plain'?'<pre>'+esc(text(f))+'</pre>':
        '<img src="'+url(f)+'" alt="'+esc(f.name)+'">'
      showModal('attachment',f.name,'<div class="attachment-content">'+view+
        '<div class="line-bar"><small>'+format(f)+' · '+units(bytes(f))+'</small>'+
        '<a class="outline" href="'+url(f)+'" download="'+esc(f.name)+'">保存附件</a></div></div>')
    }
  }
  document.addEventListener('click',event=>{
    const el=event.target.closest('button[data-file-action]')
    if(el && !el.disabled)click(el).catch(e=>toast(e.message))
  })
  return {sync,clear,payload}
}
