import 'package:flutter/material.dart';

void main() => runApp(const NoavaranApp());

const navy = Color(0xFF071B35);
const navy2 = Color(0xFF0D2B4D);
const turquoise = Color(0xFF12B8C5);
const silver = Color(0xFFD8E4ED);
const services = [
  ('تعمیر یخچال', 'Refrigerator repair', Icons.kitchen_rounded),
  ('تعمیر سردخانه', 'Cold room repair', Icons.ac_unit_rounded),
  ('تعمیر کولر گازی', 'Air conditioner', Icons.mode_cool_rounded),
  ('کمپرسور اسکرو و پیستونی', 'Compressors', Icons.settings_rounded),
  ('درایر تبریدی', 'Refrigerated dryer', Icons.filter_alt_rounded),
  ('لوازم گازسوز', 'Gas appliances', Icons.local_fire_department_rounded),
  ('تعمیر لباسشویی', 'Washing machine', Icons.local_laundry_service_rounded),
  ('فر، هود و توستر', 'Oven, hood & toaster', Icons.microwave_rounded),
  ('ماشین‌آلات بسته‌بندی', 'Packaging machines', Icons.precision_manufacturing_rounded),
];

class NoavaranApp extends StatefulWidget {
  const NoavaranApp({super.key});
  @override
  State<NoavaranApp> createState() => _NoavaranAppState();
}
class _NoavaranAppState extends State<NoavaranApp> {
  bool dark = true;
  bool english = false;
  @override
  Widget build(BuildContext context) => MaterialApp(
    debugShowCheckedModeBanner: false,
    title: 'Noavaran Service',
    theme: ThemeData(
      useMaterial3: true,
      brightness: dark ? Brightness.dark : Brightness.light,
      scaffoldBackgroundColor: dark ? navy : const Color(0xFFF3F7FA),
      colorScheme: ColorScheme.fromSeed(seedColor: turquoise, brightness: dark ? Brightness.dark : Brightness.light),
      fontFamily: 'Roboto',
    ),
    home: MainShell(
      dark: dark, english: english,
      onTheme: () => setState(() => dark = !dark),
      onLanguage: () => setState(() => english = !english),
    ),
  );
}

class MainShell extends StatefulWidget {
  final bool dark, english;
  final VoidCallback onTheme, onLanguage;
  const MainShell({super.key, required this.dark, required this.english, required this.onTheme, required this.onLanguage});
  @override
  State<MainShell> createState() => _MainShellState();
}
class _MainShellState extends State<MainShell> {
  int tab = 0;
  @override
  Widget build(BuildContext context) {
    final en = widget.english;
    final pages = [
      HomePage(en: en, onRequest: () => setState(() => tab = 1)),
      RequestPage(en: en),
      PartsPage(en: en),
      AboutPage(en: en),
    ];
    return Directionality(
      textDirection: en ? TextDirection.ltr : TextDirection.rtl,
      child: Scaffold(
        appBar: AppBar(
          backgroundColor: widget.dark ? navy : Colors.white,
          title: Row(children: [
            Container(width: 38,height: 38,decoration: BoxDecoration(color: turquoise.withOpacity(.15),borderRadius: BorderRadius.circular(12)),child: const Icon(Icons.build_circle_rounded,color: turquoise)),
            const SizedBox(width: 10),
            const Expanded(child: Text('نوآوران سرویس',style: TextStyle(fontWeight: FontWeight.w900))),
          ]),
          actions: [
            IconButton(onPressed: widget.onLanguage, tooltip: 'Language', icon: Text(en ? 'FA' : 'EN',style: const TextStyle(fontWeight: FontWeight.bold,color: turquoise))),
            IconButton(onPressed: widget.onTheme, icon: Icon(widget.dark ? Icons.light_mode_rounded : Icons.dark_mode_rounded)),
          ],
        ),
        body: IndexedStack(index: tab, children: pages),
        bottomNavigationBar: NavigationBar(
          selectedIndex: tab,
          onDestinationSelected: (v) => setState(() => tab = v),
          destinations: [
            NavigationDestination(icon: const Icon(Icons.home_rounded), label: en ? 'Home' : 'خانه'),
            NavigationDestination(icon: const Icon(Icons.add_task_rounded), label: en ? 'Request' : 'درخواست'),
            NavigationDestination(icon: const Icon(Icons.shopping_bag_rounded), label: en ? 'Parts' : 'قطعات'),
            NavigationDestination(icon: const Icon(Icons.info_outline_rounded), label: en ? 'About' : 'درباره ما'),
          ],
        ),
      ),
    );
  }
}

class HomePage extends StatelessWidget {
  final bool en; final VoidCallback onRequest;
  const HomePage({super.key, required this.en, required this.onRequest});
  @override
  Widget build(BuildContext context) => ListView(padding: const EdgeInsets.all(18), children: [
    Container(
      padding: const EdgeInsets.all(22),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(26),
        gradient: const LinearGradient(colors: [navy2, Color(0xFF124B68)], begin: Alignment.topRight, end: Alignment.bottomLeft),
        border: Border.all(color: turquoise.withOpacity(.35)),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        const Icon(Icons.engineering_rounded, color: turquoise, size: 42),
        const SizedBox(height: 14),
        Text(en ? 'Professional repair services' : 'خدمات تخصصی تعمیر و نگهداری', style: const TextStyle(fontSize: 23,fontWeight: FontWeight.w900,color: Colors.white)),
        const SizedBox(height: 8),
        Text(en ? 'Home appliances, cooling systems and industrial machinery.' : 'تعمیرات تخصصی لوازم خانگی، تجهیزات سرمایشی و ماشین‌آلات صنعتی.',style: const TextStyle(color: silver,height: 1.8)),
        const SizedBox(height: 18),
        FilledButton.icon(onPressed: onRequest, icon: const Icon(Icons.add), label: Text(en ? 'Submit repair request' : 'ثبت درخواست تعمیر')),
      ]),
    ),
    const SizedBox(height: 24),
    Text(en ? 'Our services' : 'خدمات ما',style: const TextStyle(fontSize: 20,fontWeight: FontWeight.w900)),
    const SizedBox(height: 12),
    GridView.builder(
      shrinkWrap: true, physics: const NeverScrollableScrollPhysics(),
      itemCount: services.length, gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(crossAxisCount: 2,mainAxisSpacing: 10,crossAxisSpacing: 10,childAspectRatio: 1.35),
      itemBuilder: (context,i) => Container(
        padding: const EdgeInsets.all(13),
        decoration: BoxDecoration(color: Theme.of(context).cardColor,borderRadius: BorderRadius.circular(18),border: Border.all(color: turquoise.withOpacity(.2))),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start,mainAxisAlignment: MainAxisAlignment.center,children: [
          Icon(services[i].$3,color: turquoise,size: 27),const SizedBox(height: 8),
          Text(en ? services[i].$2 : services[i].$1,style: const TextStyle(fontWeight: FontWeight.bold,fontSize: 12.5)),
        ]),
      ),
    ),
    const SizedBox(height: 20),
    Container(padding: const EdgeInsets.all(16),decoration: BoxDecoration(borderRadius: BorderRadius.circular(18),color: turquoise.withOpacity(.10)),child: Row(children: [const Icon(Icons.phone_in_talk_rounded,color: turquoise),const SizedBox(width: 12),const Expanded(child: Text('09128468437',style: TextStyle(fontSize: 18,fontWeight: FontWeight.bold))),Text(en ? 'Call us' : 'تماس با ما')])),
  ]);
}

class RequestPage extends StatefulWidget {
  final bool en; const RequestPage({super.key,required this.en});
  @override State<RequestPage> createState()=>_RequestPageState();
}
class _RequestPageState extends State<RequestPage>{
  final name=TextEditingController(), phone=TextEditingController(), city=TextEditingController(), detail=TextEditingController();
  String? service;
  @override void dispose(){name.dispose();phone.dispose();city.dispose();detail.dispose();super.dispose();}
  @override Widget build(BuildContext context){
    final en=widget.en;
    InputDecoration deco(String label,IconData icon)=>InputDecoration(labelText:label,prefixIcon:Icon(icon),border:OutlineInputBorder(borderRadius:BorderRadius.circular(14)));
    return ListView(padding:const EdgeInsets.all(18),children:[
      Text(en?'Repair request':'ثبت درخواست تعمیر',style:const TextStyle(fontSize:22,fontWeight:FontWeight.w900)),
      const SizedBox(height:8),
      Text(en?'Demo form — information is not sent to a server yet.':'فرم آزمایشی — اطلاعات فعلاً به سرور ارسال نمی‌شود.',style:TextStyle(color:Colors.orange.shade300)),
      const SizedBox(height:18),
      TextField(controller:name,decoration:deco(en?'Full name':'نام و نام خانوادگی',Icons.person_outline)),
      const SizedBox(height:12),
      TextField(controller:phone,keyboardType:TextInputType.phone,decoration:deco(en?'Phone number':'شماره تماس',Icons.phone_outlined)),
      const SizedBox(height:12),
      TextField(controller:city,decoration:deco(en?'City':'شهر',Icons.location_city_outlined)),
      const SizedBox(height:12),
      DropdownButtonFormField<String>(value:service,decoration:deco(en?'Select service':'انتخاب خدمت',Icons.build_outlined),items:services.map((s)=>DropdownMenuItem(value:s.$1,child:Text(en?s.$2:s.$1))).toList(),onChanged:(v)=>setState(()=>service=v)),
      const SizedBox(height:12),
      TextField(controller:detail,maxLines:4,decoration:deco(en?'Describe the problem':'شرح خرابی دستگاه',Icons.description_outlined)),
      const SizedBox(height:18),
      FilledButton.icon(onPressed:()=>showDialog(context:context,builder:(c)=>AlertDialog(title:Text(en?'Demo only':'نسخه آزمایشی'),content:Text(en?'The form is ready visually. Server connection will be added later.':'فرم از نظر ظاهری آماده است؛ اتصال به سرور در مرحله بعد انجام می‌شود.'),actions:[TextButton(onPressed:()=>Navigator.pop(c),child:const Text('باشه'))])),icon:const Icon(Icons.send_rounded),label:Text(en?'Submit request':'ثبت درخواست')),
    ]);
  }
}

class PartsPage extends StatelessWidget{
 final bool en; const PartsPage({super.key,required this.en});
 @override Widget build(BuildContext context)=>Center(child:Padding(padding:const EdgeInsets.all(28),child:Column(mainAxisAlignment:MainAxisAlignment.center,children:[const Icon(Icons.inventory_2_outlined,size:58,color:turquoise),const SizedBox(height:16),Text(en?'Spare parts catalog':'فروش قطعات یدکی',style:const TextStyle(fontSize:21,fontWeight:FontWeight.bold)),const SizedBox(height:8),Text(en?'Products and prices will appear here when added.':'پس از اضافه شدن کالاها، تصاویر و قیمت‌ها در این بخش نمایش داده می‌شوند.',textAlign:TextAlign.center,style:TextStyle(color:Theme.of(context).hintColor,height:1.8))])));
}
class AboutPage extends StatelessWidget{
 final bool en; const AboutPage({super.key,required this.en});
 @override Widget build(BuildContext context)=>ListView(padding:const EdgeInsets.all(22),children:[
 const Icon(Icons.build_circle_rounded,color:turquoise,size:58),
 const SizedBox(height:12),
 const Text('NOAVARAN SERVICE',textAlign:TextAlign.center,style:TextStyle(fontSize:22,fontWeight:FontWeight.w900,letterSpacing:1.2)),
 const SizedBox(height:12),
 Text(en?'Specialized repair and maintenance for household, cooling and industrial equipment.':'ارائه خدمات تخصصی تعمیر و نگهداری تجهیزات خانگی، سرمایشی و ماشین‌آلات صنعتی.',textAlign:TextAlign.center,style:const TextStyle(height:1.9)),
 const SizedBox(height:24),
 const ListTile(leading:Icon(Icons.phone,color:turquoise),title:Text('09128468437')),
 const ListTile(leading:Icon(Icons.camera_alt_outlined,color:turquoise),title:Text('@noavaran.service')),
 ]);
}
