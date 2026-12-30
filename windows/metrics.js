// Embedded at compile time. Align the measurements and button semantics
// with the macOS WebKit checks in src/executor/page-check.swift.
(async function inspect(steps){
  const normalize=v=>(v||'').trim().replace(/\s+/g,' ');
  const controls=()=>Array.from(document.querySelectorAll('button,[role="button"],input[type="button"]'))
    .filter(b=>b.getClientRects().length && !b.disabled && !b.closest('[inert]') &&
      getComputedStyle(b).visibility!=='hidden' && getComputedStyle(b).pointerEvents!=='none');
  const wait=ms=>new Promise(done=>setTimeout(done,ms));
  let passed=0, fault=0;
  const initialWidth=document.documentElement.scrollWidth;
  for(const step of steps){
    const matches=controls().filter(b=>[b.innerText,b.value,b.getAttribute('aria-label'),b.title]
      .some(v=>normalize(v)===normalize(step.click)));
    if(matches.length!==1){fault=1;break}
    const button=matches[0];
    button.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
    const bounds=button.getBoundingClientRect();
    const hit=document.elementFromPoint(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
    if(!button.contains(hit)){fault=2;break}
    button.click();
    await wait(130);
    const expected=normalize(step.expect);
    let ok=false;
    for(let i=0;i<8;i++){
      if(normalize(document.body.innerText).includes(expected) ||
        controls().some(b=>normalize(b.getAttribute('aria-label'))===expected)){ok=true;break}
      await wait(100);
    }
    if(!ok){fault=3;break}
    passed++;
  }
  const body=document.body, root=document.documentElement;
  return {
    width:innerWidth, height:innerHeight, scrollWidth:root.scrollWidth,
    overflow:Math.max(initialWidth,root.scrollWidth)>innerWidth+2,passed,fault,
    controls:document.querySelectorAll('button,input,select,textarea,[role="button"]').length,
    headings:document.querySelectorAll('h1,h2,h3').length,
    meaningful:!!body && !!(body.innerText.trim() || body.querySelector('img,svg,canvas,video')),
    brokenImages:Array.from(document.images).filter(im=>im.complete && !im.naturalWidth).length,
    errors:Number(window.__uniaiPageProblems)||0
  };
})
