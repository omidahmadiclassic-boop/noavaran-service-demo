import 'package:flutter/material.dart';
import 'package:file_picker/file_picker.dart';
import 'package:http/http.dart' as http;
import 'package:http_parser/http_parser.dart';
import 'package:mime/mime.dart';
import 'package:noavaran_shared/noavaran_shared.dart';

void main() => runApp(const NoavaranCustomerApp());

class NoavaranCustomerApp extends StatelessWidget {
  const NoavaranCustomerApp({super.key});
  @override
  Widget build(BuildContext context) => MaterialApp(
    debugShowCheckedModeBanner: false,
    title: 'نوآوران سرویس',
    theme: ThemeData(colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF087F91)), useMaterial3: true),
    builder: (context, child) => Directionality(textDirection: TextDirection.rtl, child: child!),
    home: const CustomerHome(),
  );
}

class CustomerHome extends StatefulWidget {
  const CustomerHome({super.key});
  @override
  State<CustomerHome> createState() => _CustomerHomeState();
}

class _CustomerHomeState extends State<CustomerHome> {
  String? token;
  bool loading = false, registerMode = false;
  String? error;
  List<dynamic> requests = [], services = [], notifications = [];
  Map<String, dynamic> workshopInfo = {};
  final name = TextEditingController(), phone = TextEditingController(), password = TextEditingController();
  final city = TextEditingController(), address = TextEditingController(), description = TextEditingController();
  String? selectedService;
  String fulfillmentType = 'customer_visit';
  List<PlatformFile> selectedFiles = [];

  NoavaranApi get api => NoavaranApi(token: token);

  @override
  void initState() {
    super.initState();
    _restore();
  }

  Future<void> _restore() async {
    final saved = await NoavaranSession.readCustomer();
    if (saved != null && saved.isNotEmpty) {
      token = saved;
      try {
        final identity = await api.get('/auth/me');
        name.text = (identity['customer']?['fullName'] ?? '').toString();
        phone.text = (identity['customer']?['phone'] ?? '').toString();
        await _loadDashboard();
      } catch (_) { await NoavaranSession.clearCustomer(); token = null; }
    }
    if (mounted) setState(() {});
  }

  Future<void> _login() async {
    setState(() { loading = true; error = null; });
    try {
      final result = await NoavaranApi().post(registerMode ? '/auth/register' : '/auth/login', {
        if (registerMode) 'fullName': name.text.trim(),
        'phone': phone.text.trim(),
        'password': password.text,
      });
      token = result['sessionToken'] as String?;
      if (token == null || token!.isEmpty) throw Exception('توکن ورود از سرور دریافت نشد.');
      name.text = (result['customer']?['fullName'] ?? name.text).toString();
      phone.text = (result['customer']?['phone'] ?? phone.text).toString();
      await NoavaranSession.saveCustomer(token!);
      await _loadDashboard();
    } catch (e) { error = e.toString().replaceFirst('Exception: ', ''); }
    if (mounted) setState(() { loading = false; });
  }

  Future<void> _loadDashboard() async {
    final results = await Future.wait([api.get('/customer/requests'), api.get('/services'), NoavaranApi().get('/workshop-info'), api.get('/customer/notifications')]);
    requests = (results[0]['requests'] as List?) ?? [];
    services = (results[1]['services'] as List?) ?? [];
    workshopInfo = Map<String, dynamic>.from(results[2]['workshop'] ?? {});
    notifications = (results[3]['notifications'] as List?) ?? [];
    if (services.isNotEmpty && selectedService == null) {
      final s = services.first;
      selectedService = (s['title_fa'] ?? s['title'] ?? s['name'] ?? '').toString();
    }
    if (requests.isNotEmpty) {
      name.text = name.text.isEmpty ? (requests.first['customer_name'] ?? '').toString() : name.text;
    }
    if (mounted) setState(() {});
  }

  Future<void> _pickFiles() async {
    final result = await FilePicker.platform.pickFiles(type: FileType.custom, allowMultiple: true, withData: true,
      allowedExtensions: ['jpg','jpeg','png','webp','mp4','mov','webm','mp3','m4a','ogg','wav']);
    if (result == null) return;
    final files = result.files.take(5).where((f) => f.bytes != null && f.size <= 25 * 1024 * 1024).toList();
    setState(() => selectedFiles = files);
    if (result.files.length > 5 || files.length != result.files.length) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('حداکثر ۵ فایل و حجم هر فایل حداکثر ۲۵ مگابایت است.')));
    }
  }

  Future<void> _submitRequest() async {
    if (selectedService == null || selectedService!.isEmpty) return;
    setState(() { loading = true; error = null; });
    try {
      final fields = <String, String>{
        'name': name.text.trim(), 'phone': phone.text.trim(),
        'service': selectedService!, 'city': city.text.trim(), 'address': address.text.trim(),
        'description': description.text.trim(), 'fulfillmentType': fulfillmentType,
      };
      final uploads = selectedFiles.map((file) {
        final type = lookupMimeType(file.name) ?? 'application/octet-stream';
        return http.MultipartFile.fromBytes('attachments', file.bytes!, filename: file.name, contentType: MediaType.parse(type));
      }).toList();
      await api.postMultipart('/requests', fields, uploads);
      description.clear();
      selectedFiles.clear();
      await _loadDashboard();
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('درخواست شما ثبت شد.')));
    } catch (e) { error = e.toString().replaceFirst('Exception: ', ''); }
    if (mounted) setState(() { loading = false; });
  }

  Future<void> _logout() async {
    try { await api.post('/auth/logout', {}); } catch (_) {}
    await NoavaranSession.clearCustomer();
    token = null; requests = [];
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    if (token == null) return Scaffold(
      appBar: AppBar(title: const Text('نوآوران سرویس')),
      body: Center(child: SingleChildScrollView(padding: const EdgeInsets.all(22), child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420), child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          const Icon(Icons.home_repair_service, size: 64, color: Color(0xFF087F91)),
          const SizedBox(height: 12), Text(registerMode ? 'ساخت حساب مشتری' : 'ورود مشتری', textAlign: TextAlign.center, style: Theme.of(context).textTheme.headlineSmall),
          if (registerMode) TextField(controller: name, decoration: const InputDecoration(labelText: 'نام و نام خانوادگی')),
          TextField(controller: phone, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'شماره موبایل')),
          TextField(controller: password, obscureText: true, decoration: const InputDecoration(labelText: 'رمز عبور')),
          if (error != null) Padding(padding: const EdgeInsets.all(8), child: Text(error!, style: const TextStyle(color: Colors.red))),
          const SizedBox(height: 12),
          FilledButton(onPressed: loading ? null : _login, child: Text(loading ? 'لطفاً صبر کنید…' : registerMode ? 'ثبت‌نام' : 'ورود')),
          TextButton(onPressed: () => setState(() { registerMode = !registerMode; error = null; }), child: Text(registerMode ? 'حساب دارم؛ ورود' : 'حساب ندارم؛ ثبت‌نام')),
        ]),
      ))),
    );

    return Scaffold(
      appBar: AppBar(title: const Text('پنل مشتری نوآوران'), actions: [IconButton(onPressed: _logout, icon: const Icon(Icons.logout), tooltip: 'خروج')]),
      body: RefreshIndicator(onRefresh: _loadDashboard, child: ListView(padding: const EdgeInsets.all(16), children: [
        Card(child: Padding(padding: const EdgeInsets.all(16), child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text('ثبت درخواست جدید', style: Theme.of(context).textTheme.titleLarge),
          TextField(controller: name, decoration: const InputDecoration(labelText: 'نام مشتری')),
          TextField(controller: phone, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'شماره موبایل')),
          TextField(controller: city, decoration: const InputDecoration(labelText: 'شهر')),
          DropdownButtonFormField<String>(value: fulfillmentType, decoration: const InputDecoration(labelText: 'نحوه دریافت خدمات'),
            items: const [DropdownMenuItem(value: 'customer_visit', child: Text('مراجعه سرویس‌کار به محل')), DropdownMenuItem(value: 'workshop_dropoff', child: Text('تحویل دستگاه به کارگاه'))],
            onChanged: (v) => setState(() => fulfillmentType = v ?? 'customer_visit')),
          if (fulfillmentType == 'workshop_dropoff') Card(color: Theme.of(context).colorScheme.surfaceContainerHighest, child: Padding(padding: const EdgeInsets.all(12), child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            const Text('اطلاعات تحویل دستگاه به کارگاه', style: TextStyle(fontWeight: FontWeight.bold)),
            Text('نشانی: ${workshopInfo['address'] ?? 'برای دریافت اطلاعات با مدیریت تماس بگیرید.'}'),
            Text('ساعت کاری: ${workshopInfo['hours'] ?? 'با هماهنگی مدیریت'}'),
          ]))),
          TextField(controller: address, maxLines: 2, decoration: const InputDecoration(labelText: 'آدرس مشتری (در صورت نیاز)')),
          const SizedBox(height: 8),
          DropdownButtonFormField<String>(value: selectedService, decoration: const InputDecoration(labelText: 'نوع خدمت'),
            items: services.map((s) { final title = (s['title_fa'] ?? s['title'] ?? s['name'] ?? 'خدمت').toString(); return DropdownMenuItem(value: title, child: Text(title)); }).toList(),
            onChanged: (v) => setState(() => selectedService = v)),
          TextField(controller: description, maxLines: 3, decoration: const InputDecoration(labelText: 'شرح مشکل')),
          OutlinedButton.icon(onPressed: loading ? null : _pickFiles, icon: const Icon(Icons.attach_file), label: const Text('افزودن عکس، فیلم یا فایل صوتی')),
          if (selectedFiles.isNotEmpty) Wrap(spacing: 6, children: selectedFiles.map((f) => Chip(label: Text(f.name, overflow: TextOverflow.ellipsis), onDeleted: () => setState(() => selectedFiles.remove(f)))).toList()),
          const SizedBox(height: 12),
          FilledButton.icon(onPressed: loading ? null : _submitRequest, icon: const Icon(Icons.send), label: const Text('ثبت درخواست')),
          if (error != null) Text(error!, style: const TextStyle(color: Colors.red)),
          const Text('ورود شما پس از ۲۴ ساعت به‌صورت خودکار منقضی می‌شود.', style: TextStyle(fontSize: 12, color: Colors.grey)),
        ]))),
        const SizedBox(height: 10),
        Text('اعلان‌های حساب کاربری', style: Theme.of(context).textTheme.titleLarge),
        if (notifications.isEmpty) const Text('اعلان جدیدی ندارید.'),
        ...notifications.take(10).map((n) => Card(child: ListTile(leading: const Icon(Icons.notifications_active_outlined), title: Text((n['title'] ?? '').toString()), subtitle: Text((n['body'] ?? '').toString())))),
        const SizedBox(height: 12),
        Text('درخواست‌های من', style: Theme.of(context).textTheme.titleLarge),
        if (requests.isEmpty) const Padding(padding: EdgeInsets.all(18), child: Text('هنوز درخواستی ثبت نکرده‌اید.')),
        ...requests.map((r) => Card(child: ListTile(
          leading: const Icon(Icons.build_circle_outlined),
          title: Text((r['service_title'] ?? 'درخواست خدمات').toString()),
          subtitle: Text('کد پیگیری: ${r['tracking_code'] ?? '—'}\nوضعیت: ${r['status'] ?? '—'}'),
          isThreeLine: true,
        ))),
      ])),
    );
  }
}
