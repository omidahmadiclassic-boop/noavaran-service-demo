import 'package:flutter/material.dart';
import 'package:noavaran_shared/noavaran_shared.dart';

void main() => runApp(const NoavaranTechnicianApp());

class NoavaranTechnicianApp extends StatelessWidget {
  const NoavaranTechnicianApp({super.key});
  @override
  Widget build(BuildContext context) => MaterialApp(
    debugShowCheckedModeBanner: false,
    title: 'اپ سرویس‌کار نوآوران',
    theme: ThemeData(colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF087F91)), useMaterial3: true),
    builder: (context, child) => Directionality(textDirection: TextDirection.rtl, child: child!),
    home: const TechnicianHome(),
  );
}

class TechnicianHome extends StatefulWidget {
  const TechnicianHome({super.key});
  @override
  State<TechnicianHome> createState() => _TechnicianHomeState();
}

class _TechnicianHomeState extends State<TechnicianHome> {
  String? token, error;
  String technicianName = '';
  bool loading = false;
  List<dynamic> jobs = [], notifications = [];
  final phone = TextEditingController(), password = TextEditingController();
  NoavaranApi get api => NoavaranApi(token: token);

  @override
  void initState() { super.initState(); _restore(); }

  Future<void> _restore() async {
    final saved = await NoavaranSession.readTechnician();
    if (saved != null && saved.isNotEmpty) {
      token = saved;
      try { await _loadJobs(); } catch (_) { await NoavaranSession.clearTechnician(); token = null; }
    }
    if (mounted) setState(() {});
  }

  Future<void> _login() async {
    setState(() { loading = true; error = null; });
    try {
      final result = await NoavaranApi().post('/admin/technician-login', {'phone': phone.text.trim(), 'password': password.text});
      token = result['sessionToken'] as String?;
      if (token == null || token!.isEmpty) throw Exception('توکن ورود دریافت نشد.');
      await NoavaranSession.saveTechnician(token!);
      await _loadJobs();
    } catch (e) { error = e.toString().replaceFirst('Exception: ', ''); }
    if (mounted) setState(() { loading = false; });
  }

  Future<void> _loadJobs() async {
    final identity = await api.get('/technician/me');
    technicianName = (identity['technician']?['fullName'] ?? '').toString();
    final data = await Future.wait([api.get('/technician/jobs'), api.get('/admin/notifications')]);
    jobs = (data[0]['jobs'] as List?) ?? [];
    notifications = (data[1]['notifications'] as List?) ?? [];
    if (mounted) setState(() {});
  }

  Future<void> _appointment(Map<String, dynamic> job, String response) async {
    setState(() { loading = true; error = null; });
    try {
      await api.post('/technician/jobs/${job['id']}/appointment', {'response': response});
      await _loadJobs();
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('پاسخ زمان‌بندی برای مدیریت ارسال شد.')));
    } catch (e) { error = e.toString().replaceFirst('Exception: ', ''); }
    if (mounted) setState(() { loading = false; });
  }

  Future<void> _proposeTime(Map<String, dynamic> job) async {
    final now = DateTime.now();
    final date = await showDatePicker(context: context, initialDate: now.add(const Duration(days: 1)),
      firstDate: now, lastDate: now.add(const Duration(days: 180)));
    if (date == null || !mounted) return;
    final time = await showTimePicker(context: context, initialTime: const TimeOfDay(hour: 10, minute: 0));
    if (time == null || !mounted) return;
    final start = DateTime(date.year, date.month, date.day, time.hour, time.minute);
    final end = start.add(const Duration(hours: 2));
    setState(() { loading = true; error = null; });
    try {
      await api.post('/technician/jobs/${job['id']}/appointment', {
        'response': 'counter_proposed',
        'proposedStart': start.toUtc().toIso8601String(),
        'proposedEnd': end.toUtc().toIso8601String(),
        'note': 'زمان جایگزین پیشنهادی سرویس‌کار',
      });
      await _loadJobs();
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('زمان جایگزین برای مدیریت ارسال شد.')));
    } catch (e) { error = e.toString().replaceFirst('Exception: ', ''); }
    if (mounted) setState(() { loading = false; });
  }

  Future<void> _changeStatus(Map<String, dynamic> job, String status) async {
    setState(() { loading = true; error = null; });
    try {
      await api.post('/technician/jobs/${job['id']}/status', {'status': status});
      await _loadJobs();
    } catch (e) { error = e.toString().replaceFirst('Exception: ', ''); }
    if (mounted) setState(() { loading = false; });
  }

  Future<void> _report(Map<String, dynamic> job) async {
    final diagnosis = TextEditingController(), work = TextEditingController();
    final labor = TextEditingController(text: '0'), parts = TextEditingController(text: '0');
    final usedParts = TextEditingController();
    final ok = await showDialog<bool>(context: context, builder: (context) => AlertDialog(
      title: const Text('گزارش تعمیر'),
      content: SingleChildScrollView(child: Column(mainAxisSize: MainAxisSize.min, children: [
        TextField(controller: diagnosis, maxLines: 2, decoration: const InputDecoration(labelText: 'عیب‌یابی و تشخیص')),
        TextField(controller: work, maxLines: 3, decoration: const InputDecoration(labelText: 'کارهای انجام‌شده')),
        TextField(controller: labor, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'هزینه اجرت (ریال)')),
        TextField(controller: usedParts, maxLines: 2, decoration: const InputDecoration(labelText: 'قطعات مصرفی (هر قطعه در یک خط)')),
        TextField(controller: parts, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'هزینه قطعات (ریال)')),
      ])),
      actions: [TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('انصراف')),
        FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('ذخیره گزارش'))],
    ));
    if (ok != true) return;
    final laborValue = double.tryParse(labor.text) ?? 0, partsValue = double.tryParse(parts.text) ?? 0;
    setState(() { loading = true; error = null; });
    try {
      await api.post('/technician/jobs/${job['id']}/report', {
        'diagnosis': diagnosis.text, 'workDone': work.text,
        'partsUsed': usedParts.text.split(RegExp(r'\r?\n')).map((x) => x.trim()).where((x) => x.isNotEmpty).map((x) => {'name': x, 'quantity': 1}).toList(),
        'laborCost': laborValue, 'partsCost': partsValue, 'totalCost': laborValue + partsValue,
      });
      await _loadJobs();
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('گزارش تعمیر ذخیره شد.')));
    } catch (e) { error = e.toString().replaceFirst('Exception: ', ''); }
    if (mounted) setState(() { loading = false; });
  }


  Future<void> _changePassword() async {
    final current = TextEditingController(), next = TextEditingController(), confirm = TextEditingController();
    final accepted = await showDialog<bool>(context: context, builder: (context) => AlertDialog(
      title: const Text('درخواست تغییر رمز'),
      content: SingleChildScrollView(child: Column(mainAxisSize: MainAxisSize.min, children: [
        TextField(controller: current, obscureText: true, decoration: const InputDecoration(labelText: 'رمز فعلی')),
        TextField(controller: next, obscureText: true, decoration: const InputDecoration(labelText: 'رمز جدید (حداقل ۸ کاراکتر)')),
        TextField(controller: confirm, obscureText: true, decoration: const InputDecoration(labelText: 'تکرار رمز جدید')),
      ])),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('انصراف')),
        FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('ارسال درخواست')),
      ],
    ));
    if (accepted != true || !mounted) return;
    if (next.text.length < 8 || next.text != confirm.text) {
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('رمز جدید باید حداقل ۸ کاراکتر باشد و تکرار آن یکسان باشد.')));
      return;
    }
    setState(() { loading = true; error = null; });
    try {
      final result = await api.post('/admin/password-change', {'currentPassword': current.text, 'newPassword': next.text});
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text((result['message'] ?? 'درخواست ثبت شد.').toString())));
    } catch (e) { error = e.toString().replaceFirst('Exception: ', ''); }
    if (mounted) setState(() { loading = false; });
  }
  Future<void> _logout() async {
    try { await api.post('/admin/logout', {}); } catch (_) {}
    await NoavaranSession.clearTechnician();
    token = null; jobs = [];
    if (mounted) setState(() {});
  }

  String _date(dynamic value) {
    if (value == null) return 'زمان تعیین نشده';
    final date = DateTime.tryParse(value.toString())?.toLocal();
    if (date == null) return value.toString();
    return '${date.year}/${date.month.toString().padLeft(2, '0')}/${date.day.toString().padLeft(2, '0')}  ${date.hour.toString().padLeft(2, '0')}:${date.minute.toString().padLeft(2, '0')}';
  }

  @override
  Widget build(BuildContext context) {
    if (token == null) return Scaffold(appBar: AppBar(title: const Text('اپ سرویس‌کار نوآوران')),
      body: Center(child: SingleChildScrollView(padding: const EdgeInsets.all(24), child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420), child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          const Icon(Icons.engineering, size: 66, color: Color(0xFF087F91)),
          Text('ورود سرویس‌کار', textAlign: TextAlign.center, style: Theme.of(context).textTheme.headlineSmall),
          TextField(controller: phone, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'شماره موبایل')),
          TextField(controller: password, obscureText: true, decoration: const InputDecoration(labelText: 'رمز عبور')),
          if (error != null) Text(error!, style: const TextStyle(color: Colors.red)),
          const SizedBox(height: 12),
          FilledButton(onPressed: loading ? null : _login, child: Text(loading ? 'لطفاً صبر کنید…' : 'ورود')),
        ]),
      ))));

    return Scaffold(
      appBar: AppBar(title: Text('مأموریت‌های ${technicianName.isEmpty ? 'سرویس‌کار' : technicianName}'),
        actions: [IconButton(onPressed: loading ? null : _changePassword, tooltip: "تغییر رمز", icon: const Icon(Icons.password)), IconButton(onPressed: loading ? null : _loadJobs, icon: const Icon(Icons.refresh)), IconButton(onPressed: _logout, icon: const Icon(Icons.logout))]),
      body: RefreshIndicator(onRefresh: _loadJobs, child: ListView(padding: const EdgeInsets.all(14), children: [
        if (error != null) Padding(padding: const EdgeInsets.all(8), child: Text(error!, style: const TextStyle(color: Colors.red))),
        Text('فقط مأموریت‌های ارجاع‌شده به حساب شما نمایش داده می‌شود.', style: Theme.of(context).textTheme.bodySmall),
        if (notifications.isNotEmpty) ...[
          Text('اعلان‌های مدیریت', style: Theme.of(context).textTheme.titleMedium),
          ...notifications.take(5).map((n) => Card(child: ListTile(leading: const Icon(Icons.notifications_active_outlined), title: Text((n['title'] ?? '').toString()), subtitle: Text((n['body'] ?? '').toString())))),
        ],
        if (jobs.isEmpty) const Padding(padding: EdgeInsets.all(24), child: Center(child: Text('فعلاً مأموریتی به شما ارجاع نشده است.'))),
        ...jobs.map((raw) {
          final job = Map<String, dynamic>.from(raw as Map);
          final response = (job['appointment_response'] ?? 'pending').toString();
          final status = (job['status'] ?? '').toString();
          final attachments = (job['attachments'] as List?) ?? [];
          return Card(margin: const EdgeInsets.symmetric(vertical: 8), child: Padding(padding: const EdgeInsets.all(14), child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Text('${job['service_title'] ?? 'مأموریت خدماتی'}', style: Theme.of(context).textTheme.titleMedium),
            Text('کد پیگیری: ${job['tracking_code'] ?? '—'}'),
            Text('مشتری: ${job['customer_name'] ?? '—'} | ${job['customer_phone'] ?? '—'}'),
            Text('شهر و آدرس: ${job['city'] ?? '—'}، ${job['address'] ?? '—'}'),
            Text(job['fulfillment_type'] == 'workshop_dropoff' ? 'نوع مأموریت: تعمیر دستگاه تحویل‌شده به کارگاه' : 'زمان مراجعه: ${_date(job['estimated_visit_start'])} تا ${_date(job['estimated_visit_end'])}'),
            Text('وضعیت: $status | پاسخ زمان: $response'),
            if ((job['description'] ?? '').toString().isNotEmpty) Text('شرح مشکل: ${job['description']}'),
            if (attachments.isNotEmpty) Text('تعداد پیوست‌ها: ${attachments.length}'),
            if (job['fulfillment_type'] != 'workshop_dropoff' && response == 'pending') Wrap(spacing: 8, children: [
              FilledButton(onPressed: loading ? null : () => _appointment(job, 'confirmed'), child: const Text('تأیید زمان')),
              OutlinedButton(onPressed: loading ? null : () => _appointment(job, 'rejected'), child: const Text('عدم امکان حضور')),
              OutlinedButton(onPressed: loading ? null : () => _proposeTime(job), child: const Text('پیشنهاد زمان دیگر')),
            ]),
            if (response == 'counter_proposed') const Text('زمان جایگزین شما برای بررسی مدیریت ارسال شده است.'),
            Wrap(spacing: 8, runSpacing: 8, children: [
              OutlinedButton.icon(onPressed: loading ? null : () => _report(job), icon: const Icon(Icons.assignment), label: const Text('گزارش تعمیر و هزینه')),
              if (status != 'in_progress' && status != 'completed') FilledButton.tonal(onPressed: loading ? null : () => _changeStatus(job, 'in_progress'), child: const Text('شروع کار')),
              if (status != 'completed') FilledButton(onPressed: loading ? null : () => _changeStatus(job, 'completed'), child: const Text('اتمام کار')),
            ]),
          ])));
        }),
      ])),
    );
  }
}
