const {copyFileSync,mkdirSync}=require('node:fs')
mkdirSync('dist',{recursive:true})
for(const name of ['index.html','today.css','today.js'])copyFileSync(name,'dist/'+name)
console.log('已生成 dist/index.html')
