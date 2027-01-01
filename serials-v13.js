/*
 * Серии + Торрент: плагин для Lampa (Android / Android TV)
 * Список серий с превью 16:9, одна раздача на сезон, фильтр по качеству и сидам.
 */
(function () {
  'use strict';

  if (window.es_plugin_loaded) return;
  window.es_plugin_loaded = true;

  var QUALITY_KEY = 'es_quality';
  var BIND_KEY = 'es_bindings';
  var VOICE_KEY = 'es_voice';
  var CUSTOM_KEY = 'es_voice_custom';
  var SEASON_KEY = 'es_last_season';
  var EPISODE_KEY = 'es_last_episode';
  var VOICES = [
    ['Дубляж', /дубл[яи]|дублирован|(^|[\s\[(|,+\/])dub($|[\s\])|,+\/])/i],
    ['LostFilm', /lost\s?film/i],
    ['HDRezka', /hd\s?rezka|rezka/i],
    ['Кубик в кубе', /кубик\s*в\s*кубе|кубик³|kubik/i],
    ['Kerob', /kerob/i],
    ['TVShows', /tv\s?shows/i],
    ['NewStudio', /new\s?studio/i],
    ['RHS', /(^|[^a-z])(rhs|red\s?head\s?sound)($|[^a-z])/i],
    ['Amedia', /amedia|амедиа/i],
    ['AlexFilm', /alex\s?film/i],
    ['ColdFilm', /cold\s?film/i],
    ['BaibaKo', /baibako/i],
    ['Jaskier', /jaskier/i],
    ['Novamedia', /nova\s?media/i],
    ['ViruseProject', /viruse?\s?project/i],
    ['Пифагор', /пифагор|pifagor/i],
    ['Невафильм', /невафильм|nevafilm/i],
    ['AniLibria', /anilibria/i]
  ];
  var VIDEO = /\.(mkv|mp4|avi|ts|m4v)$/i;
  var HDR_KEY = 'es_hdr';
  var activeTorrentHash = null;
  var exitTimer = null;
  var searchCache = {};
  var FILE_RETRIES = 15; // запросов file_stats с паузой 1 секунда
  var QUALITIES = [
    { id: 'uhd', title: '4K (2160p)' },
    { id: 'fhd', title: '1080p' },
    { id: 'hd', title: '720p' }
  ];
  var FORMATS = [
    { id: 'any', title: 'Любой формат' },
    { id: 'dv', title: 'Dolby Vision' },
    { id: 'hdr', title: 'HDR / HDR10+' },
    { id: 'sdr', title: 'SDR (обычный)' }
  ];
  var job = null; // текущая отменяемая операция

  /* ---------- общие функции ---------- */

  function noty(text) { Lampa.Noty.show(text); }

  function esc(text) {
    return String(text == null ? '' : text).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function hasCyrillic(text) { return /[а-яё]/i.test(String(text || '')); }

  function showName(m) { return m._ru_name || m.ru_title || m.name || m.title || m.original_name || ''; }
  function originalName(m) { return m.original_name || m.original_title || m.name || m.title || ''; }

  function cachedRussianName(m) {
    if (!m) return '';
    if (m._ru_name) return m._ru_name;
    var candidates = [m.ru_title, m.name, m.title];
    if (m.translations && Array.isArray(m.translations.translations)) {
      m.translations.translations.forEach(function (tr) {
        if (tr && tr.iso_639_1 === 'ru' && tr.data) {
          candidates.push(tr.data.name, tr.data.title);
        }
      });
    }
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i] && hasCyrillic(candidates[i])) {
        m._ru_name = String(candidates[i]).trim();
        return m._ru_name;
      }
    }
    return '';
  }

  // Гарантирует русское название сериала (из карточки или TMDB ru-RU)
  function resolveRussianName(movie, done) {
    var ready = cachedRussianName(movie);
    if (ready) return done(ready);
    if (!movie || !movie.id || !Lampa.TMDB) return done(showName(movie));

    var url = 'tv/' + movie.id + '?api_key=' + Lampa.TMDB.key() + '&language=ru-RU';
    new Lampa.Reguest().silent(Lampa.TMDB.api(url), function (data) {
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch (e) { data = null; }
      }
      var ru = data && (data.name || data.title);
      if (ru) movie._ru_name = String(ru).trim();
      done(movie._ru_name || showName(movie));
    }, function () {
      done(showName(movie));
    });
  }

  function preferred() {
    var value = Lampa.Storage.get(QUALITY_KEY, 'fhd');
    return /^(uhd|fhd|hd)$/.test(value) ? value : 'fhd';
  }
  function preferredFormat() { return Lampa.Storage.get(HDR_KEY, 'any') || 'any'; }

  function image(size, path) { return path ? Lampa.TMDB.image('t/p/' + size + path) : ''; }

  function getField(name) {
    var v = Lampa.Storage.field(name);
    if (v !== undefined && v !== null && v !== '') return v;
    return Lampa.Storage.get(name, '');
  }

  /* ---------- качество и сортировка ---------- */

  function releaseTitle(item) { return String(item.Title || item.title || ''); }

  function resolution(item) {
    var t = releaseTitle(item);
    if (/2160\s*[pр]/i.test(t)) return 2160;
    if (/1080\s*[piр]|full\s?hd|\bfhd\b/i.test(t)) return 1080;
    if (/720\s*[pр]/i.test(t)) return 720;
    if (/\b4k\b|\buhd\b/i.test(t)) return 2160;
    if (/480\s*[pр]|dvdrip|sdtv|satrip/i.test(t)) return 480;
    var q = item.info && parseInt(item.info.quality, 10);
    return q || 0;
  }

  function seeders(item) { return parseInt(item.Seeders || item.seeders || 0, 10) || 0; }

  function matches(item, mode) {
    var r = resolution(item);
    if (mode === 'fhd') return r === 1080;
    if (mode === 'uhd') return r >= 2160;
    if (mode === 'hd') return r === 720;
    return true;
  }

  function formatText(item) {
    return releaseTitle(item) + ' ' + ((item.info && item.info.videotype) || '');
  }
  function isDV(item) {
    return /dolby\s*vision|(^|[^a-zа-я])(dv|dovi|p[578])($|[^a-zа-я0-9])/i.test(formatText(item));
  }
  function isHDR(item) {
    return /(^|[^a-z])(hdr(10)?\+?|hlg)($|[^a-z])/i.test(formatText(item));
  }
  function matchesFormat(item, format) {
    if (format === 'dv') return isDV(item);
    if (format === 'hdr') return isHDR(item);
    if (format === 'sdr') return !isDV(item) && !isHDR(item);
    return true;
  }
  function fits(item) { return matches(item, preferred()) && matchesFormat(item, preferredFormat()); }

  // Выше разрешение, затем DV, HDR, затем сиды
  function byQuality(a, b) {
    return resolution(b) - resolution(a) ||
      (isDV(b) ? 2 : isHDR(b) ? 1 : 0) - (isDV(a) ? 2 : isHDR(a) ? 1 : 0) ||
      seeders(b) - seeders(a);
  }

  // Подходящие под фильтры всегда выше остальных
  function sortResults(list) {
    return list.slice().sort(function (a, b) {
      var fa = fits(a), fb = fits(b);
      return fa !== fb ? (fa ? -1 : 1) : byQuality(a, b);
    });
  }

  // Раздачи с выбранной студией поднимаются наверх, порядок внутри групп сохраняется
  function voiceFirst(list, voice) {
    if (!voice) return list;
    return list.filter(function (r) { return hasVoice(r, voice); })
      .concat(list.filter(function (r) { return !hasVoice(r, voice); }));
  }

  /* ---------- озвучки ---------- */

  function voiceText(item) {
    var extra = [].concat((item.info && item.info.voices) || [], item.voices || [], item.Voices || []);
    return releaseTitle(item) + ' | ' + extra.join(' | ');
  }

  function hasVoice(item, name) {
    var text = voiceText(item);
    for (var i = 0; i < VOICES.length; i++) {
      if (VOICES[i][0].toLowerCase() === name.toLowerCase()) return VOICES[i][1].test(text);
    }
    return text.toLowerCase().indexOf(name.toLowerCase()) >= 0;
  }

  function preferredVoice() {
    return String(Lampa.Storage.get(CUSTOM_KEY, '') || '').trim() ||
      (function (v) { return v === 'any' ? '' : v; })(Lampa.Storage.get(VOICE_KEY, 'any') || 'any');
  }

  // Русская дорожка: студия, пометка озвучки или русское название в релизе ("Rus Sub" не считается)
  function hasRussian(item) {
    var text = voiceText(item);
    var title = releaseTitle(item);
    if (/только\s*субтитры|sub\s*only/i.test(text)) return false;
    return /дубл|озвуч|многогол|двухгол|лицензи|кубик/i.test(text) ||
      /(^|[^a-z])(mvo|dvo|avo|dub)($|[^a-z])/i.test(text) ||
      /(^|[^a-z])rus(?!\s*sub)($|[^a-z])/i.test(text) ||
      VOICES.some(function (v) { return v[1].test(text); }) ||
      (/[а-яё]{2,}/i.test(title) && !/(^|[^a-zа-я])(sub|субтитры)($|[^a-zа-я])/i.test(title));
  }

  /* ---------- распознавание сезонов и серий ---------- */

  function range(a, b, n) {
    a = parseInt(a, 10);
    b = b ? parseInt(b, 10) : a;
    return n >= a && n <= b;
  }

  // false, только если в названии явно указаны другие сезоны
  function titleHasSeason(title, season) {
    var patterns = [
      /\bS(\d{1,2})(?:\s*-\s*S?(\d{1,2}))?(?!\d)/gi,
      /(?:сезон[ыа]?|seasons?)\s*:?\s*(\d{1,2})(?:\s*-\s*(\d{1,2}))?(?!\d)/gi,
      /(\d{1,2})(?:\s*-\s*(\d{1,2}))?\s*(?:сезон|season)/gi
    ];
    var found = false;
    for (var i = 0; i < patterns.length; i++) {
      var m;
      while ((m = patterns[i].exec(title))) {
        found = true;
        if (range(m[1], m[2], season)) return true;
      }
    }
    return !found;
  }

  // false, только если в названии указан диапазон серий без нужной
  function titleHasEpisode(title, episode) {
    var t = String(title)
      .replace(/\d{1,2}(\s*-\s*\d{1,2})?\s*(сезон[ыа]?|seasons?)(\s*из\s*\d+)?/gi, ' ')
      .replace(/(сезон[ыа]?|seasons?)\s*:?\s*\d{1,2}(\s*-\s*\d{1,2})?(?!\d)(\s*из\s*\d+)?/gi, ' ');
    var m = t.match(/s\d{1,2}\s*[.:]?\s*e(\d{1,3})(?:\s*-\s*e?(\d{1,3}))?/i) ||
      t.match(/(\d{1,3})\s*-\s*(\d{1,3})\s*(?:сери|эпизод)/i) ||
      t.match(/(?:серии|серия|эпизоды?)\s*:?\s*(\d{1,3})\s*-\s*(\d{1,3})/i) ||
      t.match(/(?:серии|серия|эпизоды?)\s*:?\s*(\d{1,3})(?!\d|\s*-|\s*(?:из|of))/i);
    if (m) return range(m[1], m[2], episode);
    m = t.match(/(\d{1,3})(?:\s*-\s*(\d{1,3}))?\s*(?:из|of)\s*\d{1,3}/i);
    if (!m) return true;
    // "8 из 10" значит, что вышли серии 1-8
    return m[2] ? range(m[1], m[2], episode) : episode <= +m[1];
  }

  function parseFile(path, fallbackSeason) {
    var parts = String(path).split(/[\/\\]/);
    var name = parts.pop().replace(VIDEO, '');
    var folder = parts.join(' ');
    var m;

    m = name.match(/s(\d{1,2})[\s._-]*e[p]?(\d{1,3})(?!\d)/i) ||
        name.match(/(?:^|[^\d])(\d{1,2})[xх](\d{2,3})(?!\d)/i);
    if (m) return { season: +m[1], episode: +m[2] };

    var season = null;
    var s = folder.match(/(?:season|сезон)[\s._-]*(\d{1,2})/i) ||
            folder.match(/(\d{1,2})[\s._-]*(?:season|сезон)/i) ||
            folder.match(/(?:^|[\s._\[(-])s(\d{1,2})(?!\d)/i) ||
            name.match(/(\d{1,2})[\s._-]*(?:season|сезон)/i);
    if (s) season = +s[1];

    var clean = name.replace(/\b(2160|1080|720|576|480)[pi]?\b/gi, ' ')
      .replace(/\b[xh]\.?26[45]\b|\b[257]\.[01]\b|\b(19|20)\d{2}\b|\b(8|10)[\s-]?bit\b/gi, ' ');

    m = clean.match(/(\d{1,3})[\s._-]*(?:серия|эпизод)/i) ||
        clean.match(/(?:серия|эпизод|episode)[\s._-]*(\d{1,3})/i) ||
        clean.match(/(?:^|[\s._\[(-])(?:e|ep)[\s._]?(\d{1,3})(?!\d)/i) ||
        clean.match(/^\s*(\d{1,3})(?=[\s._)\]-]|$)/) ||
        clean.match(/[\s._]-[\s._]*(\d{1,3})(?=[\s._\[(]|$)/) ||
        clean.match(/[\[(](\d{1,3})[\])]/);
    if (!m) return null;
    return { season: season === null ? fallbackSeason : season, episode: +m[1] };
  }

  // Карта "номер серии -> файл" для нужного сезона
  function episodeMap(files, season, torrentTitle) {
    var map = {};
    // если имя раздачи называет другой сезон, файлы без номера сезона не берём
    var fallback = titleHasSeason(torrentTitle || '', season) ? season : -1;
    files.forEach(function (f) {
      if (!VIDEO.test(f.path) || /sample|trailer|трейлер/i.test(f.path)) return;
      var p = parseFile(f.path, fallback);
      if (!p || p.season !== season) return;
      if (!map[p.episode] || map[p.episode].length < f.length) map[p.episode] = f;
    });
    return map;
  }

  /* ---------- привязки и запоминание позиции ---------- */

  function bindKey(movie, season) { return movie.id + '_' + season; }

  function bindings() { return Lampa.Storage.get(BIND_KEY, '{}') || {}; }

  function saveBinding(movie, season, bind) {
    var all = bindings();
    all[bindKey(movie, season)] = bind;
    Lampa.Storage.set(BIND_KEY, all);
  }

  function savedSeason(movie) {
    if (!movie || !movie.id) return 0;
    var all = Lampa.Storage.get(SEASON_KEY, '{}') || {};
    return parseInt(all[movie.id], 10) || 0;
  }

  function saveSeason(movie, season) {
    if (!movie || !movie.id || !season) return;
    var all = Lampa.Storage.get(SEASON_KEY, '{}') || {};
    all[movie.id] = season;
    Lampa.Storage.set(SEASON_KEY, all);
  }

  function savedEpisode(movie, season) {
    if (!movie || !movie.id || !season) return 0;
    var all = Lampa.Storage.get(EPISODE_KEY, '{}') || {};
    return parseInt(all[bindKey(movie, season)], 10) || 0;
  }

  function saveEpisode(movie, season, episode) {
    if (!movie || !movie.id || !season || !episode) return;
    var all = Lampa.Storage.get(EPISODE_KEY, '{}') || {};
    all[bindKey(movie, season)] = episode;
    Lampa.Storage.set(EPISODE_KEY, all);
  }

  /* ---------- отмена и загрузка ---------- */

  function startJob() {
    stopJob();
    clearTimeout(exitTimer); // новый запуск сразу после возврата из плеера
    var current = { dead: false, timer: null };
    job = current;
    Lampa.Loading.start(function () {
      stopJob();
      Lampa.Controller.toggle('content');
    });
    return current;
  }

  function stopJob() {
    if (!job) return;
    job.dead = true;
    clearTimeout(job.timer);
    job = null;
    Lampa.Loading.stop();
  }

  /* ---------- TorrServer (штатные методы Lampa) ---------- */

  var serverError = '';   // последний ответ об ошибке
  var addFailures = 0;    // неудачные добавления подряд

  // Адрес TorrServe из активного слота настроек Lampa
  function serverUrl() {
    var two = Lampa.Storage.get('torrserver_use_link', '') === 'two';
    var first = Lampa.Storage.get('torrserver_url', '');
    var second = Lampa.Storage.get('torrserver_url_two', '');
    var url = String((two ? second || first : first || second) || 'http://localhost:8090').trim();
    if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
    return url.replace(/\/+$/, '');
  }

  function errorText(e) {
    if (typeof e === 'string') return e;
    e = e || {};
    var body = String(e.responseText || e.response || e.message || '').replace(/\s+/g, ' ').slice(0, 150);
    var code = e.status || 0;
    var text = 'HTTP ' + code + (e.statusText ? ' ' + e.statusText : '') + (body ? ': ' + body : '');
    if (!code && !body) text += ' (соединение не установлено или запрос заблокирован)';
    return text;
  }

  // Lampa.Reguest: сначала нативный клиент Android, при обрыве без кода — обычный запрос Lampa
  function torrserve(path, body, type, done, fail) {
    var params = { dataType: type, timeout: 20000 };
    var login = Lampa.Storage.get('torrserver_login', '') || '';
    var password = Lampa.Storage.get('torrserver_password', '') || '';
    if (login && password) {
      var pair = login + ':' + password;
      var encoded = Lampa.Base64 && Lampa.Base64.encode ? Lampa.Base64.encode(pair) :
        btoa(unescape(encodeURIComponent(pair)));
      params.headers = { Authorization: 'Basic ' + encoded };
    }
    var address = serverUrl() + path;
    var post = body ? JSON.stringify(body) : false;

    function send(method, onError) {
      var net = new Lampa.Reguest();
      net.timeout(20000);
      net[method](address, function (answer) {
        if (type === 'json' && typeof answer === 'string') {
          try { answer = JSON.parse(answer); } catch (e) {
            return fail({ status: 200, responseText: answer });
          }
        }
        done(answer);
      }, onError, post, params);
    }

    var probe = new Lampa.Reguest();
    if (typeof probe['native'] !== 'function') return send('silent', fail);
    send('native', function (first) {
      if (first && first.status) return fail(first);
      send('silent', fail);
    });
  }

  function dropTorrent(hash) {
    torrserve('/torrents', { action: 'drop', hash: hash }, 'text', function () {}, function () {});
  }

  function removeActive() {
    if (!activeTorrentHash) return;
    var hash = activeTorrentHash;
    activeTorrentHash = null;
    torrserve('/torrents', { action: 'rem', hash: hash }, 'text', function () {}, function (e) {
      noty('Не удалось удалить раздачу: ' + errorText(e));
    });
  }

  // Внешний плеер не присылает destroy: считаем выходом возврат в Lampa
  function watchPlayerExit() {
    var left = false;
    Lampa.Player.listener.follow('destroy', removeActive);
    document.addEventListener('visibilitychange', function () {
      clearTimeout(exitTimer);
      if (document.hidden) left = !!activeTorrentHash;
      else if (left) exitTimer = setTimeout(function () { left = false; removeActive(); }, 3000);
    });
  }

  function checkServer() {
    noty('Проверяю ' + serverUrl());
    torrserve('/echo', null, 'text', function (answer) {
      noty('TorrServe отвечает: ' + answer);
    }, function (e) {
      noty('TorrServe: ' + errorText(e));
    });
  }

  function abort(text) {
    stopJob();
    noty(text);
    Lampa.Controller.toggle('content');
  }

  // Добавляет раздачу по HTTP API TorrServe и ждёт file_stats
  function loadFiles(task, movie, bind, done, fail) {
    function poll(hash, tries) {
      if (task.dead) return;
      var answered = false;
      function again(e) {
        if (answered || task.dead) return;
        answered = true;
        if (e) serverError = errorText(e);
        clearTimeout(task.timer);
        if (tries >= FILE_RETRIES) {
          torrserve('/torrents', { action: 'drop', hash: hash }, 'text', function () {}, function () {});
          if (!e) serverError = 'раздача не отдала список файлов за отведённое время';
          return fail();
        }
        task.timer = setTimeout(function () { poll(hash, tries + 1); }, 1000);
      }
      task.timer = setTimeout(function () { again({ message: 'таймаут запроса' }); }, 45000);
      torrserve('/torrents', { action: 'get', hash: hash }, 'json', function (json) {
        if (answered || task.dead) return;
        var files = json && json.file_stats;
        if (!files || !files.length) return again();
        answered = true;
        clearTimeout(task.timer);
        done(hash, files);
      }, again);
    }

    function addFailed(e) {
      if (task.dead) return;
      serverError = errorText(e);
      addFailures++;
      if (addFailures >= 3) {
        return abort('TorrServe ' + serverUrl() + ' — ' + serverError);
      }
      fail();
    }

    torrserve('/torrents', {
      action: 'add',
      link: bind.link,
      title: bind.title,
      poster: image('w300', movie.poster_path),
      save_to_db: false
    }, 'json', function (json) {
      if (task.dead) return;
      if (!json || !json.hash) return addFailed({ status: 200, responseText: 'в ответе нет hash' });
      addFailures = 0;
      if (json.file_stats && json.file_stats.length) return done(json.hash, json.file_stats);
      task.timer = setTimeout(function () { poll(json.hash, 1); }, 1000);
    }, addFailed);
  }

  /* ---------- поиск раздач по Jackett ---------- */

  function jackettConfig() {
    var two = getField('parser_use_link') === 'two';
    var url = getField(two ? 'jackett_url_two' : 'jackett_url') ||
      getField('jackett_url') || getField('jackett_url_two') || '';
    var key = getField(two ? 'jackett_key_two' : 'jackett_key') ||
      getField('jackett_key') || getField('jackett_key_two') || '';
    url = String(url).trim().replace(/\/+$/, '');
    if (url && !/^https?:\/\//i.test(url)) url = 'http://' + url;
    return { url: url, key: String(key).trim() };
  }

  // Прямой запрос к Jackett (native -> silent); если ссылка Jackett не задана — штатный парсер Lampa
  function requestReleases(query, ruTitle, origTitle, movie, success, error) {
    var cfg = jackettConfig();

    if (!cfg.url) {
      return Lampa.Parser.get({
        search: query, search_one: ruTitle, search_two: origTitle, movie: movie, page: 1
      }, success, error);
    }

    var indexers = getField('jackett_interview') === 'healthy' ? 'status:healthy' : 'all';
    var year = String(movie.first_air_date || '').slice(0, 4);
    var address = cfg.url + '/api/v2.0/indexers/' + indexers + '/results' +
      '?apikey=' + encodeURIComponent(cfg.key) +
      '&Query=' + encodeURIComponent(query) +
      '&title=' + encodeURIComponent(ruTitle) +
      '&title_original=' + encodeURIComponent(origTitle) +
      (year ? '&year=' + year : '') +
      '&is_serial=2';

    function send(method, onError) {
      var net = new Lampa.Reguest();
      net.timeout(20000);
      net[method](address, function (data) {
        if (typeof data === 'string') {
          try { data = JSON.parse(data); } catch (e) { return onError(e); }
        }
        if (data && Array.isArray(data.Results)) success(data);
        else onError();
      }, onError);
    }

    var probe = new Lampa.Reguest();
    if (typeof probe['native'] !== 'function') return send('silent', error);
    send('native', function (first) {
      if (first && first.status) return error(first);
      send('silent', error);
    });
  }

  function search(task, movie, season, done) {
    var cacheKey = bindKey(movie, season), cached = searchCache[cacheKey];
    if (cached && Date.now() - cached.time < 600000) {
      return setTimeout(function () { if (!task.dead) done(sortResults(cached.results), false); }, 0);
    }

    resolveRussianName(movie, function (ruTitle) {
      if (task.dead) return;
      var origTitle = originalName(movie);
      var year = String(movie.first_air_date || '').slice(0, 4);
      var sPad = season < 10 ? '0' + season : String(season);
      var queries = [
        ruTitle,
        ruTitle + ' ' + season + ' сезон',
        ruTitle + ' S' + sPad,
        origTitle
      ]
        .concat(year ? [ruTitle + ' ' + year, origTitle + ' ' + year] : [])
        .filter(function (q, i, a) { return q && a.indexOf(q) === i; });
      var seen = {}, results = [], errors = 0;

      function next(i) {
        if (task.dead) return;
        if (i >= queries.length) {
          if (results.length) searchCache[cacheKey] = { time: Date.now(), results: results };
          return done(sortResults(results), errors === i);
        }
        requestReleases(queries[i], ruTitle, origTitle, movie, function (data) {
          if (task.dead) return;
          ((data && data.Results) || []).forEach(function (r) {
            var link = releaseLink(r);
            if (!link || seen[link] || !titleHasSeason(releaseTitle(r), season) || !hasRussian(r)) return;
            seen[link] = true;
            results.push(r);
          });
          next(i + 1);
        }, function () {
          errors++;
          next(i + 1);
        });
      }

      next(0);
    });
  }

  // MagnetUri, затем magnet из guid/Link, затем InfoHash, и только потом ссылка на .torrent
  function releaseLink(item) {
    var magnet = [item.MagnetUri, item.Guid, item.guid, item.Link].filter(function (v) {
      return typeof v === 'string' && v.indexOf('magnet:') === 0;
    })[0];
    if (magnet) return magnet;
    if (item.InfoHash) return 'magnet:?xt=urn:btih:' + item.InfoHash;
    return item.MagnetUri || item.Link || '';
  }

  function toBind(item) {
    return { link: releaseLink(item), title: releaseTitle(item) || 'torrent' };
  }

  /* ---------- воспроизведение ---------- */

  function timeline(movie, season, episode) {
    var key = [season, season > 10 ? ':' : '', episode, originalName(movie)].join('');
    return Lampa.Timeline.view(Lampa.Utils.hash(key));
  }

  function streamUrl(hash, file) {
    return serverUrl() + '/stream/' + encodeURIComponent(file.path) +
      '?link=' + hash + '&index=' + file.id + '&play';
  }

  function copy(item) {
    var result = {};
    Object.keys(item).forEach(function (k) { result[k] = item[k]; });
    return result;
  }

  function launch(ctx, hash, map) {
    var movie = ctx.movie, season = ctx.season;
    saveSeason(movie, season);
    saveEpisode(movie, season, ctx.episode);
    var numbers = Object.keys(map).map(Number).sort(function (a, b) { return a - b; });
    var playlist = numbers.map(function (n) {
      var info = ctx.episodes.filter(function (e) { return e.episode_number === n; })[0];
      return {
        title: showName(movie) + ' • S' + season + 'E' + n + (info && info.name ? ' • ' + info.name : ''),
        url: streamUrl(hash, map[n]),
        timeline: timeline(movie, season, n),
        season: season,
        episode: n,
        torrent_hash: hash
      };
    });

    Lampa.Favorite.add('history', movie, 100);
    Lampa.Player.callback(function () { Lampa.Controller.toggle('content'); });
    // копии элементов: список доходит до внешнего плеера, а циклических ссылок нет
    var current = copy(playlist[numbers.indexOf(ctx.episode)]);
    // внешнему плееру (Vimu) список нужен уже при запуске: даём копии без обратных ссылок
    if (Lampa.Storage.field('player') !== 'inner') current.playlist = playlist.map(copy);
    if (activeTorrentHash !== hash) removeActive();
    activeTorrentHash = hash;
    Lampa.Player.play(current);
    Lampa.Player.playlist(playlist);
  }

  // Пробует раздачу; успех, если в ней есть нужная серия
  function attempt(task, ctx, bind, onMiss, onError) {
    loadFiles(task, ctx.movie, bind, function (hash, files) {
      var map = episodeMap(files, ctx.season, bind.title);
      if (!map[ctx.episode]) {
        dropTorrent(hash);
        return onMiss();
      }
      bind.hash = hash;
      saveBinding(ctx.movie, ctx.season, bind);
      stopJob();
      launch(ctx, hash, map);
    }, onError);
  }

  function playEpisode(ctx) {
    saveSeason(ctx.movie, ctx.season);
    saveEpisode(ctx.movie, ctx.season, ctx.episode);
    addFailures = 0;
    var task = startJob();
    var all = bindings();
    var own = all[bindKey(ctx.movie, ctx.season)];

    if (!own) {
      // сборник, привязанный к другому сезону, может содержать и этот
      var key = Object.keys(all).filter(function (k) {
        return k.indexOf(ctx.movie.id + '_') === 0 && titleHasSeason(all[k].title, ctx.season);
      })[0];
      if (key) own = { link: all[key].link, title: all[key].title };
    }

    if (!own) return autoPick(task, ctx);
    var next = function () { autoPick(task, ctx, own.link); };
    attempt(task, ctx, own, next, next);
  }

  function autoPick(task, ctx, skip) {
    if (task.dead) return;
    var voice = preferredVoice();

    function manual(text) {
      stopJob();
      noty(text);
      openReleases(ctx);
    }

    search(task, ctx.movie, ctx.season, function (results, broken) {
      var good = results.filter(function (r) {
        return fits(r) && seeders(r) > 0 && releaseLink(r) !== skip &&
          titleHasEpisode(releaseTitle(r), ctx.episode);
      });
      if (voice && good.length && !good.some(function (r) { return hasVoice(r, voice); })) {
        noty('Озвучка «' + voice + '» не найдена, беру другую русскую');
      }
      good = voiceFirst(good, voice);

      serverError = '';
      var list = good.slice(0, 8);

      (function tryNext(i) {
        if (task.dead) return;
        if (i >= list.length) {
          return manual(broken ? 'Jackett не ответил. Проверьте адрес и ключ Jackett в настройках парсера.' :
            'Не нашлось рабочей раздачи с этой серией. ' + (serverError || 'Выберите вручную.'));
        }
        var next = function () { tryNext(i + 1); };
        attempt(task, ctx, toBind(list[i]), next, next);
      })(0);
    });
  }

  function openReleases(ctx) {
    Lampa.Activity.push({
      component: 'es_releases',
      title: 'Раздачи • сезон ' + ctx.season,
      movie: ctx.movie,
      ctx: ctx,
      page: 1
    });
  }

  /* ---------- базовый экран с пультом и тачем ---------- */

  function screen(self, object) {
    var scroll = new Lampa.Scroll({ mask: true, over: true, step: 250 });
    var html = $('<div class="es"></div>');
    var body = $('<div class="es__body"></div>');
    var last = null;

    scroll.minus();
    scroll.append(body);
    html.append(scroll.render());

    self.body = body;

    self.focusable = function (el) {
      el.on('hover:focus', function () {
        last = el[0];
        scroll.update(el, true);
      });
      return el;
    };

    self.scrollTo = function (el) {
      if (el) scroll.update(el, true);
    };

    self.refresh = function (target) {
      if (target) last = target[0];
      var active = Lampa.Activity.active();
      if (active && active.activity === self.activity) self.start();
    };

    self.start = function () {
      Lampa.Controller.add('content', {
        toggle: function () {
          Lampa.Controller.collectionSet(scroll.render());
          Lampa.Controller.collectionFocus(last || false, scroll.render());
        },
        up: function () {
          if (Navigator.canmove('up')) Navigator.move('up');
          else Lampa.Controller.toggle('head');
        },
        down: function () { if (Navigator.canmove('down')) Navigator.move('down'); },
        left: function () {
          if (Navigator.canmove('left')) Navigator.move('left');
          else Lampa.Controller.toggle('menu');
        },
        right: function () { if (Navigator.canmove('right')) Navigator.move('right'); },
        back: function () { Lampa.Activity.backward(); }
      });
      Lampa.Controller.toggle('content');
    };

    self.pause = function () {};
    self.stop = function () {};
    self.render = function () { return html; };
    self.destroy = function () {
      self.dead = true;
      stopJob();
      scroll.destroy();
      html.remove();
    };
  }

  /* ---------- экран серий ---------- */

  function EpisodesComponent(object) {
    var self = this;
    var movie = object.movie;
    var season = object.season;
    var episodes = [];
    var created = false;
    saveSeason(movie, season);
    screen(this, object);

    function context(ep) {
      return { movie: movie, season: season, episode: ep.episode_number, episodes: episodes };
    }

    function preview(box, ep) {
      var sources = [image('w500', ep.still_path), image('w500', movie.backdrop_path), image('w500', movie.poster_path)]
        .filter(Boolean);
      var img = $('<img alt="">');
      var i = 0;
      img.on('error', function () {
        if (++i < sources.length) img.attr('src', sources[i]);
        else img.remove();
      });
      if (sources.length) {
        img.attr('src', sources[0]);
        box.prepend(img);
      }
    }

    function progress(card, ep) {
      var percent = timeline(movie, season, ep.episode_number).percent || 0;
      card.find('.es-card__progress').toggle(percent > 0).css('width', Math.min(percent, 100) + '%');
      card.toggleClass('es-card--seen', percent >= 90);
      card.find('.es-card__seen').text(percent >= 90 ? ' • ✓ просмотрено' :
        (percent > 0 ? ' • просмотрено ' + Math.round(percent) + '%' : ''));
    }

    // Определяет серию, с которой продолжить просмотр
    function resumeCard(cards, mark) {
      if (!cards.length) return mark;
      var lastEp = savedEpisode(movie, season);
      var inProgress = cards.filter(function (c) {
        var p = timeline(movie, season, c.ep.episode_number).percent || 0;
        return p > 0 && p < 90;
      });
      if (inProgress.length) {
        var match = inProgress.filter(function (c) { return c.ep.episode_number === lastEp; })[0];
        return (match || inProgress[inProgress.length - 1]).card;
      }
      if (lastEp) {
        for (var i = 0; i < cards.length; i++) {
          if (cards[i].ep.episode_number === lastEp) {
            var p = timeline(movie, season, lastEp).percent || 0;
            if (p >= 90 && i + 1 < cards.length) return cards[i + 1].card;
            return cards[i].card;
          }
        }
      }
      var lastSeen = -1;
      for (var j = 0; j < cards.length; j++) {
        if ((timeline(movie, season, cards[j].ep.episode_number).percent || 0) >= 90) lastSeen = j;
      }
      if (lastSeen >= 0) return cards[Math.min(lastSeen + 1, cards.length - 1)].card;
      return cards[0].card;
    }

    // Подтягивает недостающие русские названия и описания серий из интернета (TMDB, CUB, Ru-источники)
    function fillOverviews(done) {
      // Очищаем уже загруженные нерусские тексты, чтобы не выводить английский
      episodes.forEach(function (ep) {
        if (ep.overview && !hasCyrillic(ep.overview)) ep.overview = '';
        if (ep.name && !hasCyrillic(ep.name)) ep.name = '';
      });

      if (episodes.every(function (ep) { return ep.overview && hasCyrillic(ep.overview); })) return done();

      function applyList(list) {
        if (!Array.isArray(list)) return;
        list.forEach(function (other) {
          if (!other) return;
          var num = parseInt(other.episode_number || other.number || other.episode, 10);
          var text = String(other.overview || other.description || other.summary || '')
            .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          var title = String(other.name || other.title || '').trim();
          if (!num) return;
          episodes.forEach(function (ep) {
            if (ep.episode_number !== num) return;
            if (text && hasCyrillic(text) && !ep.overview) ep.overview = text;
            if (title && hasCyrillic(title) && !ep.name) ep.name = title;
          });
        });
      }

      var pending = 4;
      var finished = false;
      function finish() {
        if (finished || self.dead) return;
        finished = true;
        clearTimeout(timer);
        done();
      }
      function step() {
        if (--pending <= 0) finish();
      }
      var timer = setTimeout(finish, 8000);

      // 0. Проверка: если в самом объекте movie.seasons уже есть русские описания серий
      if (Array.isArray(movie.seasons)) {
        movie.seasons.forEach(function (s) {
          if (s && s.season_number === season && Array.isArray(s.episodes)) {
            applyList(s.episodes);
          }
        });
      }

      // 1. Внутренний источник Lampa (CUB / локализованные метаданные)
      try {
        Lampa.Api.seasons(movie, [season], function (data) {
          applyList(data && data[season] && data[season].episodes);
          step();
        });
      } catch (e) { step(); }

      // 2. TMDB строго на русском языке (ru-RU)
      var key = Lampa.TMDB.key();
      var ruUrl = Lampa.TMDB.api('tv/' + movie.id + '/season/' + season + '?api_key=' + key + '&language=ru-RU');
      new Lampa.Reguest().silent(ruUrl, function (ruData) {
        if (typeof ruData === 'string') { try { ruData = JSON.parse(ruData); } catch (e) { ruData = null; } }
        applyList(ruData && ruData.episodes);
        step();
      }, step);

      // 3. Русские описания из Википедии (список серий сериала на ru.wikipedia.org)
      resolveRussianName(movie, function (ruTitle) {
        if (!ruTitle || !hasCyrillic(ruTitle)) return step();
        var searchQuery = ruTitle + ' список серий';
        var wikiSearch = 'https://ru.wikipedia.org/w/api.php?action=query&list=search&srsearch=' +
          encodeURIComponent(searchQuery) + '&srlimit=3&format=json&origin=*';
        new Lampa.Reguest().silent(wikiSearch, function (sData) {
          if (typeof sData === 'string') { try { sData = JSON.parse(sData); } catch (e) { sData = null; } }
          var hits = (sData && sData.query && sData.query.search) || [];
          var page = hits.filter(function (h) {
            return /сери|эпизод|сезон/i.test(h.title) || h.title.toLowerCase().indexOf(ruTitle.toLowerCase()) >= 0;
          })[0] || hits[0];
          if (!page || !page.pageid) return step();

          var parseUrl = 'https://ru.wikipedia.org/w/api.php?action=parse&pageid=' + page.pageid +
            '&prop=text&format=json&origin=*';
          new Lampa.Reguest().silent(parseUrl, function (pData) {
            if (typeof pData === 'string') { try { pData = JSON.parse(pData); } catch (e) { pData = null; } }
            var rawHtml = pData && pData.parse && pData.parse.text && pData.parse.text['*'];
            if (rawHtml) {
              var box = $('<div></div>').html(rawHtml);
              var parsed = [];
              var currentSeason = 1;
              box.find('h2, h3, tr').each(function () {
                var el = $(this);
                if (el.is('h2, h3')) {
                  var hm = el.text().match(/сезон\s*(\d{1,2})|(\d{1,2})\s*сезон/i);
                  if (hm) currentSeason = parseInt(hm[1] || hm[2], 10);
                  return;
                }
                if (currentSeason !== season) return;
                var cells = el.find('td, th');
                if (cells.length >= 2) {
                  var numMatch = $(cells[0]).text().trim().match(/^(\d{1,3})$/) ||
                    (cells.length >= 3 && $(cells[1]).text().trim().match(/^(\d{1,3})$/));
                  if (numMatch) {
                    var epNum = parseInt(numMatch[1], 10);
                    var nextRow = el.next('tr');
                    var descText = '';
                    if (nextRow.length && nextRow.find('td').length === 1) {
                      descText = nextRow.text().replace(/\[\d+\]/g, '').replace(/\s+/g, ' ').trim();
                    }
                    var titleCell = cells.length >= 3 ? $(cells[2]) : $(cells[1]);
                    var epName = titleCell.text().replace(/«|»|"|\[\d+\]/g, '').replace(/\s+/g, ' ').trim();
                    if (epNum > 0 && (descText || epName)) {
                      parsed.push({ episode_number: epNum, name: epName, overview: descText });
                    }
                  }
                }
              });
              applyList(parsed);
            }
            step();
          }, step);
        }, step);
      });

      // 4. Дополнительный поиск по Википедии ("список эпизодов" / основная статья сериала)
      resolveRussianName(movie, function (ruTitle) {
        if (!ruTitle || !hasCyrillic(ruTitle)) return step();
        var altQuery = 'Список эпизодов телесериала ' + ruTitle;
        var wikiAlt = 'https://ru.wikipedia.org/w/api.php?action=query&list=search&srsearch=' +
          encodeURIComponent(altQuery) + '&srlimit=3&format=json&origin=*';
        new Lampa.Reguest().silent(wikiAlt, function (sData) {
          if (typeof sData === 'string') { try { sData = JSON.parse(sData); } catch (e) { sData = null; } }
          var hits = (sData && sData.query && sData.query.search) || [];
          var page = hits[0];
          if (!page || !page.pageid) return step();
          var parseUrl = 'https://ru.wikipedia.org/w/api.php?action=parse&pageid=' + page.pageid +
            '&prop=text&format=json&origin=*';
          new Lampa.Reguest().silent(parseUrl, function (pData) {
            if (typeof pData === 'string') { try { pData = JSON.parse(pData); } catch (e) { pData = null; } }
            var rawHtml = pData && pData.parse && pData.parse.text && pData.parse.text['*'];
            if (rawHtml) {
              var box = $('<div></div>').html(rawHtml);
              var parsed = [];
              var currentSeason = 1;
              box.find('h2, h3, tr').each(function () {
                var el = $(this);
                if (el.is('h2, h3')) {
                  var hm = el.text().match(/сезон\s*(\d{1,2})|(\d{1,2})\s*сезон/i);
                  if (hm) currentSeason = parseInt(hm[1] || hm[2], 10);
                  return;
                }
                if (currentSeason !== season) return;
                var cells = el.find('td, th');
                if (cells.length >= 2) {
                  var numMatch = $(cells[0]).text().trim().match(/^(\d{1,3})$/) ||
                    (cells.length >= 3 && $(cells[1]).text().trim().match(/^(\d{1,3})$/));
                  if (numMatch) {
                    var epNum = parseInt(numMatch[1], 10);
                    var nextRow = el.next('tr');
                    var descText = '';
                    if (nextRow.length && nextRow.find('td').length === 1) {
                      descText = nextRow.text().replace(/\[\d+\]/g, '').replace(/\s+/g, ' ').trim();
                    }
                    var titleCell = cells.length >= 3 ? $(cells[2]) : $(cells[1]);
                    var epName = titleCell.text().replace(/«|»|"|\[\d+\]/g, '').replace(/\s+/g, ' ').trim();
                    if (epNum > 0 && (descText || epName)) {
                      parsed.push({ episode_number: epNum, name: epName, overview: descText });
                    }
                  }
                }
              });
              applyList(parsed);
            }
            step();
          }, step);
        }, step);
      });
    }

    function draw() {
      var head = $('<div class="es-head"><div class="es-head__title">' + esc(showName(movie)) +
        '</div><div class="es-btn es-season selector">Сезон ' + season + ' ▾</div>' +
        '<div class="es-btn es-mark selector">Отметить сезон просмотренным</div>' +
        '<div class="es-btn es-quality selector"></div>' +
        '<div class="es-btn es-format selector"></div>' +
        '<div class="es-btn es-voice selector"></div>' +
        '<div class="es-head__hint">ОК — смотреть сразу • удерживайте ОК — выбрать раздачу/озвучку</div></div>');
      var seasonBtn = self.focusable(head.find('.es-season'));
      var mark = self.focusable(head.find('.es-mark'));
      var qBtn = self.focusable(head.find('.es-quality'));
      var fmtBtn = self.focusable(head.find('.es-format'));
      var vBtn = self.focusable(head.find('.es-voice'));
      var cards = [];

      function showQuality() {
        var cur = QUALITIES.filter(function (q) { return q.id === preferred(); })[0] || QUALITIES[0];
        qBtn.text(cur.title + ' ▾');
      }
      function showFormat() {
        var cur = FORMATS.filter(function (f) { return f.id === preferredFormat(); })[0] || FORMATS[0];
        fmtBtn.text(cur.title + ' ▾');
      }
      function showVoice() {
        vBtn.text((preferredVoice() || 'Любая озвучка') + ' ▾');
      }

      seasonBtn.on('hover:enter', function () { chooseSeason(movie, true); });

      qBtn.on('hover:enter', function () {
        var previous = Lampa.Controller.enabled().name;
        Lampa.Select.show({
          title: 'Качество для автоподбора',
          items: QUALITIES.map(function (q) { return { title: q.title, id: q.id, selected: q.id === preferred() }; }),
          onBack: function () { Lampa.Controller.toggle(previous); },
          onSelect: function (a) {
            Lampa.Storage.set(QUALITY_KEY, a.id);
            showQuality();
            Lampa.Controller.toggle(previous);
          }
        });
      });

      fmtBtn.on('hover:enter', function () {
        var previous = Lampa.Controller.enabled().name;
        Lampa.Select.show({
          title: 'Формат видео',
          items: FORMATS.map(function (f) { return { title: f.title, id: f.id, selected: f.id === preferredFormat() }; }),
          onBack: function () { Lampa.Controller.toggle(previous); },
          onSelect: function (a) {
            Lampa.Storage.set(HDR_KEY, a.id);
            showFormat();
            Lampa.Controller.toggle(previous);
          }
        });
      });

      vBtn.on('hover:enter', function () {
        var previous = Lampa.Controller.enabled().name;
        var current = preferredVoice();
        var items = [{ title: 'Любая озвучка', id: '' }]
          .concat(VOICES.map(function (v) { return { title: v[0], id: v[0] }; }))
          .concat([{ title: 'Своя студия...', custom: true }]);
        items.forEach(function (it) {
          if (!it.custom) it.selected = it.id.toLowerCase() === current.toLowerCase();
        });
        Lampa.Select.show({
          title: 'Предпочтительная озвучка',
          items: items,
          onBack: function () { Lampa.Controller.toggle(previous); },
          onSelect: function (a) {
            if (a.custom) {
              return Lampa.Input.edit({
                title: 'Название студии',
                value: Lampa.Storage.get(CUSTOM_KEY, '') || '',
                free: true,
                nosave: true
              }, function (value) {
                Lampa.Storage.set(CUSTOM_KEY, String(value || '').trim());
                showVoice();
                Lampa.Controller.toggle(previous);
              });
            }
            Lampa.Storage.set(CUSTOM_KEY, '');
            Lampa.Storage.set(VOICE_KEY, a.id || 'any');
            showVoice();
            Lampa.Controller.toggle(previous);
          }
        });
      });

      mark.on('hover:enter', function () {
        var today = new Date().toISOString().slice(0, 10);
        cards.forEach(function (c) {
          if (c.ep.air_date && c.ep.air_date > today) return;
          var t = timeline(movie, season, c.ep.episode_number);
          t.percent = 100;
          t.time = t.duration || 0;
          Lampa.Timeline.update(t);
          progress(c.card, c.ep);
        });
        Lampa.Favorite.add('history', movie, 100);
        noty('Сезон отмечен просмотренным');
      });
      showQuality();
      showFormat();
      showVoice();
      self.body.append(head);

      episodes.forEach(function (ep) {
        var date = ep.air_date ? ep.air_date.split('-').reverse().join('.') : 'Дата неизвестна';
        var card = $('<div class="es-card selector"><div class="es-card__preview">' +
          '<div class="es-card__progress"></div></div><div class="es-card__info">' +
          '<div class="es-card__meta">Серия ' + ep.episode_number + ' • ' + date + '<span class="es-card__seen"></span></div>' +
          '<div class="es-card__name">' + esc(ep.name || 'Серия ' + ep.episode_number) + '</div>' +
          '<div class="es-card__text">' + esc(ep.overview || 'Описания пока нет.') + '</div></div></div>');
        preview(card.find('.es-card__preview'), ep);
        progress(card, ep);
        self.focusable(card);
        card.on('hover:enter', function () { playEpisode(context(ep)); });
        card.on('hover:long', function () {
          stopJob();
          openReleases(context(ep));
        });
        cards.push({ card: card, ep: ep });
        self.body.append(card);
      });

      // плеер сообщает прогресс позже, поэтому перерисовываем полоски по событиям
      if (!self.watch) {
        self.watch = function () { setTimeout(function () { if (!self.dead && self.update) self.update(); }, 300); };
        if (Lampa.Timeline.listener) Lampa.Timeline.listener.follow('update', self.watch);
        document.addEventListener('visibilitychange', self.watch);
      }
      self.update = function () { cards.forEach(function (c) { progress(c.card, c.ep); }); };
      self.first = resumeCard(cards, mark);
    }

    this.create = function () {
      if (created) return;
      created = true;
      self.activity.loader(true);
      var url = 'tv/' + movie.id + '/season/' + season + '?api_key=' + Lampa.TMDB.key() +
        '&language=ru-RU';
      new Lampa.Reguest().silent(Lampa.TMDB.api(url), function (data) {
        if (self.dead) return;
        episodes = (data && data.episodes) || [];
        fillOverviews(function () {
          self.activity.loader(false);
          if (!episodes.length) self.body.append('<div class="es-empty selector">В TMDB пока нет серий этого сезона</div>');
          else draw();
          self.activity.toggle();
          self.refresh(self.first);
          self.scrollTo(self.first);
        });
      }, function () {
        if (self.dead) return;
        self.activity.loader(false);
        self.body.append('<div class="es-empty selector">Не удалось загрузить серии. Вернитесь назад и попробуйте снова.</div>');
        self.activity.toggle();
        self.refresh();
      });
    };

    var destroy = this.destroy;
    this.destroy = function () {
      if (self.watch) {
        if (Lampa.Timeline.listener) Lampa.Timeline.listener.remove('update', self.watch);
        document.removeEventListener('visibilitychange', self.watch);
      }
      destroy();
    };

    var start = this.start;
    this.start = function () {
      if (self.update) self.update();
      start();
    };
  }

  /* ---------- экран выбора раздачи ---------- */

  function ReleasesComponent(object) {
    var self = this;
    var ctx = object.ctx;
    var results = [];
    var created = false;
    var initial = preferred();
    var formatTabs = $('<div class="es-tabs"></div>');
    var formatButtons = {};
    var format = preferredFormat();
    var tabs = $('<div class="es-tabs"></div>');
    var voiceTabs = $('<div class="es-tabs"></div>');
    var voiceButtons = {};
    var quality = initial;
    var voice = preferredVoice();
    var list = $('<div></div>');
    var buttons = {};
    screen(this, object);

    function size(bytes) {
      return bytes ? (bytes / 1073741824).toFixed(1) + ' ГБ' : '';
    }

    function choose(item) {
      saveSeason(ctx.movie, ctx.season);
      saveEpisode(ctx.movie, ctx.season, ctx.episode);
      addFailures = 0;
      serverError = '';
      var task = startJob();
      var bind = toBind(item);
      function error(text) {
        stopJob();
        noty(text);
        Lampa.Controller.toggle('content');
      }
      attempt(task, {
        movie: ctx.movie, season: ctx.season, episode: ctx.episode, episodes: ctx.episodes
      }, bind,
      function () { error('В этой раздаче не найдена серия ' + ctx.episode); },
      function () { error('Раздача не запустилась: ' + (serverError || 'нет ответа')); });
    }

    function mark(set, active) {
      $.each(set, function (key, el) { el.toggleClass('es-btn--active', key === active); });
    }

    function filter() {
      list.empty();
      mark(buttons, quality);
      mark(voiceButtons, voice);
      mark(formatButtons, format);
      var shown = voiceFirst(results.filter(function (r) {
        return matches(r, quality) && matchesFormat(r, format);
      }).sort(byQuality), voice).slice(0, 100);
      shown.forEach(function (item) {
        var r = resolution(item);
        var row = $('<div class="es-row selector"><div class="es-row__title">' + esc(releaseTitle(item)) +
          '</div><div class="es-card__meta">' + (r ? r + 'p' : 'качество не указано') + (isDV(item) ? ' DV' : '') + (isHDR(item) ? ' HDR' : '') +
          ' • сиды: ' + seeders(item) + ' • ' + size(item.Size) + ' ' + esc(item.Tracker || '') +
          '</div></div>');
        self.focusable(row).on('hover:enter', function () { choose(item); });
        list.append(row);
      });
      if (!shown.length) list.append('<div class="es-empty">Таких раздач нет. Выберите другой фильтр.</div>');
    }

    this.create = function () {
      if (created) return;
      created = true;
      function button(row, set, id, title, apply) {
        var el = $('<div class="es-btn selector">' + esc(title) + '</div>');
        set[id] = self.focusable(el);
        el.on('hover:enter', function () {
          apply();
          filter();
          self.refresh(el);
        });
        row.append(el);
      }

      QUALITIES.forEach(function (tab) {
        button(tabs, buttons, tab.id, tab.title, function () { quality = tab.id; });
      });
      FORMATS.forEach(function (tab) {
        button(formatTabs, formatButtons, tab.id, tab.title, function () { format = tab.id; });
      });
      self.body.append(tabs).append(formatTabs).append(voiceTabs).append(list);
      self.activity.loader(true);

      function voiceRow() {
        var names = VOICES.map(function (v) { return v[0]; });
        var own = preferredVoice();
        if (own && !names.some(function (n) { return n.toLowerCase() === own.toLowerCase(); })) names.push(own);
        button(voiceTabs, voiceButtons, '', 'Все озвучки', function () { voice = ''; });
        names.forEach(function (name) {
          if (!results.some(function (r) { return hasVoice(r, name); })) return;
          button(voiceTabs, voiceButtons, name, name, function () { voice = name; });
        });
      }

      // отдельная задача без общего индикатора загрузки
      var task = { dead: false };
      search(task, ctx.movie, ctx.season, function (found, broken) {
        if (self.dead) return;
        results = found;
        if (broken) noty('Jackett не ответил. Проверьте адрес и ключ Jackett в настройках парсера.');
        self.activity.loader(false);
        voiceRow();
        filter();
        self.activity.toggle();
        self.refresh(buttons[initial]);
      });
    };
  }

  /* ---------- настройки, кнопка, стили ---------- */

  function addSettings() {
    Lampa.SettingsApi.addComponent({
      component: 'es_settings',
      name: 'Серии + Торрент',
      icon: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 5h16v2H4zm0 6h16v2H4zm0 6h10v2H4z"/></svg>'
    });
    Lampa.SettingsApi.addParam({
      component: 'es_settings',
      param: {
        name: QUALITY_KEY,
        type: 'select',
        values: { uhd: '4K (2160p)', fhd: '1080p', hd: '720p' },
        'default': 'fhd'
      },
      field: { name: 'Качество раздач', description: 'Используется при автоподборе и сортировке' }
    });
    Lampa.SettingsApi.addParam({
      component: 'es_settings',
      param: {
        name: HDR_KEY,
        type: 'select',
        values: { any: 'Любой формат', dv: 'Dolby Vision', hdr: 'HDR / HDR10+', sdr: 'SDR (обычный)' },
        'default': 'any'
      },
      field: { name: 'Формат видео' }
    });
    var voices = { any: 'Все озвучки' };
    VOICES.forEach(function (v) { voices[v[0]] = v[0]; });
    Lampa.SettingsApi.addParam({
      component: 'es_settings',
      param: { name: VOICE_KEY, type: 'select', values: voices, 'default': 'any' },
      field: { name: 'Предпочтительная озвучка', description: 'Такие раздачи пробуются первыми' },
      onChange: function () { Lampa.Storage.set(CUSTOM_KEY, ''); }
    });
    Lampa.SettingsApi.addParam({
      component: 'es_settings',
      param: { name: 'es_voice_input', type: 'button' },
      field: { name: 'Своя студия озвучки', description: 'Заменяет выбор выше. Пустое значение отключает' },
      onChange: function () {
        var previous = Lampa.Controller.enabled().name;
        Lampa.Input.edit({
          title: 'Название студии',
          value: Lampa.Storage.get(CUSTOM_KEY, '') || '',
          free: true,
          nosave: true
        }, function (value) {
          Lampa.Storage.set(CUSTOM_KEY, String(value || '').trim());
          Lampa.Controller.toggle(previous);
          noty(value ? 'Сначала будет искаться: ' + value : 'Своя студия отключена');
        });
      }
    });
    Lampa.SettingsApi.addParam({
      component: 'es_settings',
      param: { name: 'es_check', type: 'button' },
      field: { name: 'Проверить TorrServe', description: 'Показывает ответ сервера или код ошибки' },
      onChange: checkServer
    });
    Lampa.SettingsApi.addParam({
      component: 'es_settings',
      param: { name: 'es_reset', type: 'button' },
      field: { name: 'Забыть все привязанные раздачи' },
      onChange: function () {
        Lampa.Storage.set(BIND_KEY, {});
        noty('Привязки удалены');
      }
    });
  }

  function openEpisodes(movie, season, replace) {
    saveSeason(movie, season);
    var activity = {
      component: 'es_episodes',
      title: showName(movie) + ' • сезон ' + season,
      movie: movie,
      season: season,
      page: 1
    };
    if (replace && Lampa.Activity.replace) Lampa.Activity.replace(activity);
    else Lampa.Activity.push(activity);
  }

  function chooseSeason(movie, replace) {
    var previous = Lampa.Controller.enabled().name;
    var seasons = (movie.seasons || []).filter(function (s) { return s.season_number > 0 && s.episode_count; })
      .map(function (s) { return { title: 'Сезон ' + s.season_number, season: s.season_number }; });
    if (!seasons.length) {
      for (var i = 1; i <= (movie.number_of_seasons || 1); i++) seasons.push({ title: 'Сезон ' + i, season: i });
    }
    Lampa.Select.show({
      title: 'Выберите сезон',
      items: seasons,
      onBack: function () { Lampa.Controller.toggle(previous); },
      onSelect: function (a) {
        Lampa.Controller.toggle(previous);
        openEpisodes(movie, a.season, replace);
      }
    });
  }

  function addButton(e) {
    var movie = e.data && e.data.movie;
    if (!movie || !(movie.number_of_seasons || movie.first_air_date)) return;
    if (movie.source && movie.source !== 'tmdb' && movie.source !== 'cub') return;
    var root = e.object.activity.render();
    if (root.find('.es-open').length) return;
    var button = $('<div class="full-start__button selector es-open"><svg viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M4 5h16v2H4zm0 6h16v2H4zm0 6h10v2H4z"/></svg><span>Серии</span></div>');
    button.on('hover:enter', function () {
      var last = savedSeason(movie);
      if (last > 0) openEpisodes(movie, last, false);
      else chooseSeason(movie, false);
    });
    button.on('hover:long', function () { chooseSeason(movie, false); });
    var place = root.find('.view--torrent');
    if (place.length) place.before(button);
    else root.find('.full-start-new__buttons, .full-start__buttons').first().append(button);
  }

  function addStyles() {
    $('body').append('<style>' +
      '.es{padding:0 1.5em}.es__body{padding-bottom:3em}' +
      '.es-head{display:flex;flex-wrap:wrap;align-items:center;margin-bottom:1em}' +
      '.es-head__title{font-size:2em;margin-right:.6em}.es-head__sub{font-size:1.3em;opacity:.7;margin-right:1em}' +
      '.es-head__hint{width:100%;opacity:.6;margin-top:.7em}' +
      '.es-tabs{display:flex;flex-wrap:wrap;margin-bottom:1em}' +
      '.es-btn{padding:.5em 1em;margin:0 .6em .5em 0;border-radius:2em;background:rgba(255,255,255,.1)}' +
      '.es-btn--active{background:rgba(255,255,255,.35)}' +
      '.es-btn.focus,.es-btn.hover{background:#fff;color:#000}' +
      '.es-card,.es-row{border:.18em solid transparent;border-radius:.8em;background:rgba(255,255,255,.05);margin-bottom:.7em;padding:.6em}' +
      '.es-card{display:flex;align-items:flex-start}' +
      '.es-card.focus,.es-card.hover,.es-row.focus,.es-row.hover{border-color:#fff;background:rgba(255,255,255,.14)}' +
      '.es-card--seen .es-card__info{opacity:.5}' +
      '.es-card__preview{position:relative;width:32%;flex-shrink:0;height:0;padding-bottom:18%;overflow:hidden;border-radius:.6em;background:#222}' +
      '.es-card__preview img{position:absolute;top:0;left:0;width:100%;height:100%;object-fit:cover;object-position:center;border-radius:.6em}' +
      '.es-card__progress{position:absolute;left:0;bottom:0;height:.3em;background:#fff;z-index:1}' +
      '.es-card__info{flex:1;min-width:0;padding-left:1em}' +
      '.es-card__meta{opacity:.65}.es-card__name{font-size:1.3em;margin:.25em 0}' +
      '.es-card__text{line-height:1.4;opacity:.8}' +
      '.es-row__title{margin-bottom:.4em;line-height:1.35;word-break:break-word}' +
      '.es-empty{padding:2em 0;opacity:.7}' +
      '@media (max-width:600px){.es{padding:0 .7em}.es-card__preview{width:40%;padding-bottom:22.5%}}' +
      '</style>');
  }

  // Сортировка результатов и в штатном окне торрентов Lampa
  function patchParser() {
    var original = Lampa.Parser.get;
    Lampa.Parser.get = function (params, success, error) {
      return original.call(Lampa.Parser, params, function (data) {
        if (data && data.Results) data.Results = sortResults(data.Results);
        if (success) success(data);
      }, error);
    };
  }

  function init() {
    noty('Серии + Торрент: версия 13');
    addStyles();
    addSettings();
    patchParser();
    watchPlayerExit();
    Lampa.Component.add('es_episodes', EpisodesComponent);
    Lampa.Component.add('es_releases', ReleasesComponent);
    Lampa.Listener.follow('full', function (e) {
      if (e.type === 'complite') addButton(e);
    });
  }

  if (window.appready) init();
  else Lampa.Listener.follow('app', function (e) {
    if (e.type === 'ready') init();
  });
})();
