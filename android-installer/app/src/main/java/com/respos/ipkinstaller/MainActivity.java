package com.respos.ipkinstaller;

import android.app.*;
import android.os.*;
import android.content.*;
import android.net.Uri;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.LinkProperties;
import java.net.NetworkInterface;
import java.net.Inet4Address;
import java.util.Enumeration;
import android.widget.*;
import java.io.*;
import java.net.*;
import java.util.concurrent.*;

public class MainActivity extends Activity {
    private EditText ipField;
    private TextView status, log, fileLabel;
    private ProgressBar progress;
    private Uri selected;
    private String selectedName = "IPK не выбран";
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private static final int PICK_IPK = 41;
    private volatile boolean serving = false;
    private ServerSocket server;
    private volatile long servedBytes = 0;
    // Build 10: retain transfer byte count for post-disconnect verification.

    @Override public void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().setStatusBarColor(0xff18212f);
        LinearLayout root = new LinearLayout(this); root.setOrientation(1); root.setPadding(24,28,24,24); root.setBackgroundColor(0xfff3f5f8);
        TextView title = new TextView(this); title.setText("webOS IPK Installer"); title.setTextSize(24); title.setTextColor(0xff172334); title.setTypeface(null,1); root.addView(title);
        TextView sub = new TextView(this); sub.setText("Установка IPK на телевизор LG webOS"); root.addView(sub);
        ipField = new EditText(this); ipField.setSingleLine(); ipField.setHint("IP телевизора"); ipField.setText(getPreferences(0).getString("tv_ip","192.168.1.10")); root.addView(ipField);
        Button choose = new Button(this); choose.setText("Выбрать IPK"); root.addView(choose);
        fileLabel = new TextView(this); fileLabel.setText(selectedName); root.addView(fileLabel);
        Button install = new Button(this); install.setText("ОТПРАВИТЬ И УСТАНОВИТЬ"); root.addView(install);
        progress = new ProgressBar(this,null,android.R.attr.progressBarStyleHorizontal); progress.setMax(100); root.addView(progress);
        status = new TextView(this); status.setText("Готово к подключению"); status.setTextSize(16); status.setPadding(0,16,0,8); root.addView(status);
        ScrollView sc = new ScrollView(this); log = new TextView(this); log.setTextSize(12); log.setTextColor(0xff344054); sc.addView(log); root.addView(sc,new LinearLayout.LayoutParams(-1,0,1));
        setContentView(root);
        choose.setOnClickListener(v -> { Intent i=new Intent(Intent.ACTION_OPEN_DOCUMENT); i.setType("*/*"); i.addCategory(Intent.CATEGORY_OPENABLE); startActivityForResult(i,PICK_IPK); });
        install.setOnClickListener(v -> startInstall());
    }
    @Override protected void onActivityResult(int req,int res,Intent data) {
        super.onActivityResult(req,res,data);
        if(req==PICK_IPK && res==RESULT_OK && data!=null) {
            selected=data.getData();
            try { getContentResolver().takePersistableUriPermission(selected,Intent.FLAG_GRANT_READ_URI_PERMISSION); } catch(Exception ignored){}
            selectedName=selected.getLastPathSegment(); fileLabel.setText(selectedName);
        }
    }
    private void say(String s) { runOnUiThread(() -> { status.setText(s); log.append(s+"\n"); }); }
    private long selectedSize() throws Exception {
        try(android.os.ParcelFileDescriptor p=getContentResolver().openFileDescriptor(selected,"r")) {
            long n=p.getStatSize(); if(n<=0) throw new IOException("Не удалось определить размер IPK"); return n;
        }
    }
    private void startInstall() {
        if(selected==null){ say("Ошибка: сначала выбери IPK"); return; }
        String ip=ipField.getText().toString().trim();
        if(ip.isEmpty()){say("Ошибка: не указан IP телевизора");return;}
        getPreferences(0).edit().putString("tv_ip",ip).apply();
        progress.setProgress(0); log.setText("");
        worker.submit(() -> { try { install(ip); } catch(Exception e){ say("ОШИБКА: "+e.getMessage()); } finally { stopServer(); } });
    }
    private void install(String ip) throws Exception {
        long expected=selectedSize();
        say("Этап 1/4: проверка Telnet 23");
        Socket tv=new Socket(); tv.connect(new InetSocketAddress(ip,23),7000); tv.setSoTimeout(1000);
        say("Подключение к телевизору установлено");
        String phoneIp=wifiIp(); if(phoneIp==null) throw new IOException("Не удалось определить IP телефона в Wi-Fi");
        say("Этап 2/4: подготовка передачи");
        servedBytes=0;
        startServer();
        String remote="/tmp/android-installer-"+System.currentTimeMillis()+".ipk";
        String url="http://"+phoneIp+":18765/package.ipk";
        say("Передача "+(expected/1024)+" КБ на телевизор");
        writeCommand(tv,"stty -echo 2>/dev/null; wget -q -O '"+remote+"' '"+url+"'; rc=$?; bytes=$(wc -c < '"+remote+"'); echo TRANSFER_RESULT:$rc:$bytes\n");
        String transfer;
        try {
            transfer=readUntil(tv,"TRANSFER_RESULT:",90000);
        } catch(SocketException disconnected) {
            // Some webOS Telnet sessions are reset after wget exits. If Android
            // served the complete package, reconnect and verify the file on TV.
            if(servedBytes < expected) throw disconnected;
            say("Telnet переподключение для проверки файла на TV");
            try { tv.close(); } catch(Exception ignored) {}
            tv=new Socket();
            tv.connect(new InetSocketAddress(ip,23),7000);
            tv.setSoTimeout(2000);
            writeCommand(tv,"echo TRANSFER_RESULT:0:$(wc -c < '"+remote+"')\r\n");
            transfer=readUntil(tv,"TRANSFER_RESULT:",15000);
        }
        // The Telnet stream contains the echoed shell command first
        // (TRANSFER_RESULT:$rc:$bytes), followed by the real numeric output.
        // Parse the last numeric result instead of the first marker occurrence.
        java.util.regex.Matcher resultMatcher=java.util.regex.Pattern
                .compile("TRANSFER_RESULT:(\\\\d+):(\\\\d+)")
                .matcher(transfer);
        String resultCode=null;
        long actual=-1;
        while(resultMatcher.find()) {
            resultCode=resultMatcher.group(1);
            try { actual=Long.parseLong(resultMatcher.group(2)); }
            catch(NumberFormatException ignored) { actual=-1; }
        }
        if(resultCode==null || actual<0)
            throw new IOException("Не удалось прочитать числовой результат передачи: "+transfer);
        if(!"0".equals(resultCode))
            throw new IOException("Телевизор сообщил ошибку wget (код "+resultCode+"): "+transfer);
        if(actual!=expected)
            throw new IOException("Размер IPK не совпал: телефон "+expected+" байт, TV "+actual+" байт");
        progress.setProgress(65); say("Файл передан и проверен: "+actual+" байт");
        say("Этап 3/4: запуск установки webOS");
        String cmd="luna-send -i -f luna://com.webos.appInstallService/dev/install '{\"id\":\"com.ares.defaultName\",\"ipkUrl\":\""+remote+"\",\"subscribe\":true}'\n";
        writeCommand(tv,cmd);
        String result=readInstall(tv,120000);
        boolean installed = java.util.regex.Pattern.compile("\\"state\\"\\s*:\\s*\\"installed\\"").matcher(result).find()
                || java.util.regex.Pattern.compile("\\"statusValue\\"\\s*:\\s*30(?:\\D|$)").matcher(result).find();
        if(!installed) throw new IOException("Нет подтверждения установки. Ответ TV: "+result);
        progress.setProgress(100); say("УСПЕШНО: webOS подтвердила установку");
        tv.close();
    }
    private String wifiIp() {
        // Prefer the active Wi-Fi network's IPv4 address (works on modern Android).
        try {
            ConnectivityManager cm=(ConnectivityManager)getSystemService(CONNECTIVITY_SERVICE);
            Network active=cm.getActiveNetwork();
            if(active!=null) {
                NetworkCapabilities caps=cm.getNetworkCapabilities(active);
                if(caps!=null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                    LinkProperties lp=cm.getLinkProperties(active);
                    if(lp!=null) for(android.net.LinkAddress la:lp.getLinkAddresses()) {
                        InetAddress a=la.getAddress();
                        if(a instanceof Inet4Address && !a.isLoopbackAddress() && !a.isLinkLocalAddress())
                            return a.getHostAddress();
                    }
                }
            }
        } catch(Exception ignored) {}
        // Fallback for devices where Android does not expose Wi-Fi LinkProperties.
        try {
            Enumeration<NetworkInterface> all=NetworkInterface.getNetworkInterfaces();
            while(all.hasMoreElements()) {
                NetworkInterface ni=all.nextElement();
                String name=ni.getName().toLowerCase(java.util.Locale.ROOT);
                if(!(name.equals("wlan0") || name.startsWith("wlan") || name.contains("wifi"))) continue;
                Enumeration<InetAddress> addresses=ni.getInetAddresses();
                while(addresses.hasMoreElements()) {
                    InetAddress a=addresses.nextElement();
                    if(a instanceof Inet4Address && !a.isLoopbackAddress() && !a.isLinkLocalAddress())
                        return a.getHostAddress();
                }
            }
        } catch(Exception ignored) {}
        return null;
    }
    private void startServer() throws Exception {
        server=new ServerSocket(18765,1,InetAddress.getByName("0.0.0.0")); serving=true;
        new Thread(() -> { try { while(serving){ Socket s=server.accept(); new Thread(() -> serveFile(s)).start(); } } catch(Exception ignored){} }).start();
    }
    private void serveFile(Socket s) {
        try(Socket c=s; InputStream in=getContentResolver().openInputStream(selected); OutputStream out=c.getOutputStream()) {
            BufferedReader r=new BufferedReader(new InputStreamReader(c.getInputStream())); String line; while((line=r.readLine())!=null && !line.isEmpty()){}
            long size=selectedSize();
            String header="HTTP/1.1 200 OK\r\nContent-Type: application/vnd.webos.ipk\r\nContent-Length: "+size+"\r\nConnection: close\r\n\r\n";
            out.write(header.getBytes("US-ASCII")); byte[] b=new byte[32768]; int n; long sent=0;
            while((n=in.read(b))!=-1){
                out.write(b,0,n);
                sent+=n;
                servedBytes=sent;
                final int p=size>0?(int)(sent*60/size):0;
                runOnUiThread(()->progress.setProgress(Math.min(60,p)));
            }
            out.flush();
            c.shutdownOutput();
        } catch(Exception e){say("Ошибка передачи: "+e.getMessage());}
    }
    private void stopServer(){serving=false; try{if(server!=null)server.close();}catch(Exception ignored){}}
    private void writeCommand(Socket s,String cmd) throws Exception { s.getOutputStream().write(cmd.getBytes("UTF-8")); s.getOutputStream().flush(); }
    // Read one Telnet data byte, consuming IAC negotiation and subnegotiation.
    // This prevents 0xFF Telnet control bytes from appearing as replacement characters.
    private int readTelnetByte(Socket s) throws IOException {
        InputStream in=s.getInputStream();
        int ch=in.read();
        if(ch!=255) return ch;
        int cmd=in.read();
        if(cmd<0) return -1;
        if(cmd==255) return 255; // escaped literal 0xFF
        if(cmd==250) { // IAC SB ... IAC SE
            int prev=-1, cur;
            while((cur=in.read())>=0) { if(prev==255 && cur==240) break; prev=cur; }
            return -2;
        }
        if(cmd==251 || cmd==252 || cmd==253 || cmd==254) {
            int option=in.read();
            if(option>=0) {
                OutputStream out=s.getOutputStream();
                if(cmd==251) { out.write(new byte[]{(byte)255,(byte)254,(byte)option}); out.flush(); } // DONT
                else if(cmd==253) { out.write(new byte[]{(byte)255,(byte)252,(byte)option}); out.flush(); } // WONT
            }
            return -2;
        }
        return -2;
    }
    private String readUntil(Socket s,String marker,int timeout) throws Exception {
        long end=System.currentTimeMillis()+timeout; StringBuilder b=new StringBuilder();
        while(System.currentTimeMillis()<end) {
            try {
                int ch=readTelnetByte(s);
                if(ch==-2) continue;
                if(ch<0) break;
                b.append((char)ch);
                // Do not depend on command echo: stty -echo is enabled during transfer.
                java.util.regex.Matcher m=java.util.regex.Pattern
                        .compile(java.util.regex.Pattern.quote(marker)+"\\d+:\\d+")
                        .matcher(b);
                if(m.find()) {
                    int markerEnd=m.end();
                    if(b.indexOf("\\n",markerEnd)>=0 || b.indexOf("\\r",markerEnd)>=0)
                        return b.toString();
                }
            } catch(SocketTimeoutException e) {}
        }
        return b.toString();
    }
    private String readInstall(Socket s,int timeout) throws Exception {
        long end=System.currentTimeMillis()+timeout; StringBuilder b=new StringBuilder();
        while(System.currentTimeMillis()<end) {
            try {
                int ch=readTelnetByte(s);
                if(ch==-2) continue;
                if(ch<0) break;
                b.append((char)ch);
                String result=b.toString();
                if(java.util.regex.Pattern.compile("\\"state\\"\\s*:\\s*\\"installed\\"").matcher(result).find()
                        || java.util.regex.Pattern.compile("\\"statusValue\\"\\s*:\\s*30(?:\\D|$)").matcher(result).find()
                        || java.util.regex.Pattern.compile("\\"returnValue\\"\\s*:\\s*false").matcher(result).find()) return result;
            } catch(SocketTimeoutException e) {}
        }
        return b.toString();
    }
}
