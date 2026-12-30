import {copyFileSync,lstatSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {files} from '../scripts/mac-payload.js'
import {ROOT,check} from '../src/common.js'

const target=process.argv[2]
check(target && !lstatSync(target,{throwIfNoEntry:false}),'请指定新的打包路径')
mkdirSync(target,{recursive:true})
const source=files.filter(p=>p.startsWith('web/desk/') ||
  (p.startsWith('src/') && /\.(m?js)$/.test(p) && !/^src\/(web|daemon|verify-bundle)\.js$/.test(p)))
source.push(...['clients.json','components.js','executor.js','front.js','host.js','native.js','process.js','dev.js','webview.js','registry.js','git.js','git-reader.mjs','jobs.js','shell.js'].map(n=>'src/windows/'+n))
for(const file of source){
  const from=join(ROOT,file),to=join(target,'app',file)
  check(lstatSync(from).isFile() && !file.includes('..'),'发布清单不符')
  mkdirSync(dirname(to),{recursive:true})
  if(file.startsWith('web/desk/') || file.startsWith('src/desk/finder')){
    const text=readFileSync(from,'utf8')
      .replaceAll('浏览器验收使用 WebKit','浏览器验收使用 Edge WebView2')
      .replaceAll('访达档案','本机档案').replaceAll('访达','资源管理器')
      .replaceAll('~/Documents/我的项目','D:/我的项目')
      .replaceAll('⌘ / Ctrl','Ctrl').replaceAll('⌘ K 或 Ctrl K','Ctrl K').replaceAll('⌘','Ctrl')
      .replaceAll('关闭浏览器不会取消任务。','任务运行时关闭窗口会收进系统托盘。双击托盘图标可返回。')
    writeFileSync(to,text,{flag:'wx'})
  }else copyFileSync(from,to)
}
writeFileSync(join(target,'app','package.json'),JSON.stringify({private:true,type:'module',name:'uniai-next-windows'}))
copyFileSync(join(ROOT,'docs','Windows.md'),join(target,'使用说明.txt'))
console.log('App payload assembled from an explicit list of',source.length,'source files.')
