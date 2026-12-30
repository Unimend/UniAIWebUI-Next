using System;
using System.IO;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;

// Original monochrome U mark, rendered at several sizes for Explorer.
class IconMaker {
    static void Main(string[] args) {
        int[] sizes = {16,24,32,48,64,128,256};
        using (BinaryWriter file = new BinaryWriter(File.Create(args[0]))) {
            file.Write((short)0); file.Write((short)1); file.Write((short)sizes.Length);
            int end = 6 + sizes.Length*16;
            for(int i=0; i<sizes.Length; i++) {
                int n=sizes[i];
                using (var icon = new Bitmap(n,n))
                using (var g = Graphics.FromImage(icon))
                using (var box = new GraphicsPath())
                using (var line = new Pen(Color.White,19))
                using (var paper = new SolidBrush(Color.FromArgb(22,23,26)))
                using (var png = new MemoryStream()) {
                    g.SmoothingMode=SmoothingMode.AntiAlias;
                    g.ScaleTransform(n/192f,n/192f);
                    box.AddArc(4,4,80,80,180,90);
                    box.AddArc(108,4,80,80,270,90);
                    box.AddArc(108,108,80,80,0,90);
                    box.AddArc(4,108,80,80,90,90);
                    box.CloseFigure();
                    g.FillPath(paper,box);
                    line.StartCap=line.EndCap=LineCap.Round;
                    g.DrawLine(line,53,51,53,98);
                    g.DrawArc(line,53,55,86,86,0,180);
                    g.DrawLine(line,139,84,139,98);
                    g.FillEllipse(Brushes.MediumSpringGreen,126,39,26,26);
                    icon.Save(png,ImageFormat.Png);
                    byte[] data=png.ToArray();
                    file.Seek(6+16*i,SeekOrigin.Begin);
                    file.Write((byte)(n%256));file.Write((byte)(n%256));file.Write((short)0);
                    file.Write((short)1);file.Write((short)32);file.Write(data.Length);file.Write(end);
                    file.Seek(end,SeekOrigin.Begin);file.Write(data);
                    end+=data.Length;
                }
            }
        }
    }
}
