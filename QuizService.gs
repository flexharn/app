/**
 * COMPONENTE: QuizService.gs
 * PAPEL: Lógica de partida: sorteio, correção e pontuação.
 * FUNCIONALIDADES: startQuiz(user); submitAnswer(user, question, option); finishQuiz(user).
 * INTEGRAÇÕES: QuestionRepository.gs, AnswerRepository.gs, ScoreRepository.gs, PlayerProfileService.gs.
 */

const QuizService = {
  /**
   * Gera um novo quiz (sorts questions aleatórias)
   * @param {string} userId
   * @param {number} size - quantas questões (default CONFIG.GAME.QUIZ_SIZE)
   * @returns {Object} { quiz_id, questions: [{...}, ...] }
   */
  generateQuiz(userId, size = CONFIG.GAME.QUIZ_SIZE, concept = null) {
    try {
      const quizId = IdUtil.uuid();
      let allQuestions = SpreadsheetService.readAll(CONFIG.SHEETS.QUESTIONS);

      // Quiz dirigido: filtra por conceito quando informado (Aprender/Progresso).
      if (concept) {
        const key = String(concept).trim();
        const filtered = allQuestions.filter(
          q => String(q.concept || '').trim() === key
        );
        if (filtered.length > 0) {
          allQuestions = filtered;
        } else {
          LoggerService.warn('Nenhuma questão para o conceito; usando geral', { concept: key });
        }
      }

      if (allQuestions.length === 0) {
        LoggerService.warn('Nenhuma questão disponível');
        throw new Error('Nenhuma questão disponível');
      }

      // Embaralha e pega as N primeiras
      const shuffled = this._shuffle(allQuestions);
      const selectedQuestions = shuffled.slice(0, Math.min(size, shuffled.length));
      CacheLayer.put(this._attemptKey(userId, quizId), {
        questionIds: selectedQuestions.map(q => q.question_id),
        answeredQuestionIds: [],
      }, 21600);

      LoggerService.debug('Quiz gerado', {
        user_id: userId,
        quiz_id: quizId,
        questionCount: selectedQuestions.length,
      });

      return {
        quiz_id: quizId,
        questions: selectedQuestions.map(q => ({
          question_id: q.question_id,
          quiz_id: quizId,
          text: q.question_text,
          options: [
            { id: 'a', text: q.option_a },
            { id: 'b', text: q.option_b },
            ...(q.option_c ? [{ id: 'c', text: q.option_c }] : []),
            ...(q.option_d ? [{ id: 'd', text: q.option_d }] : []),
          ],
          // NÃO inclui correct_answer aqui (é segredo!)
        })),
      };
    } catch (e) {
      LoggerService.error('Erro ao gerar quiz', e);
      throw e;
    }
  },

  /**
   * Processa resposta do usuário
   * @param {string} userId
   * @param {string} questionId
   * @param {string} selectedAnswer - "a", "b", "c" ou "d"
   * @param {string} quizId
   * @returns {Object} { isCorrect, xpEarned, explanation }
   */
  submitAnswer(userId, questionId, selectedAnswer, quizId) {
    const lock = LockService.getScriptLock();
    lock.waitLock(CONFIG.LOCK_TIMEOUT_SECONDS * 1000);

    try {
      const attemptKey = this._attemptKey(userId, quizId);
      const attempt = CacheLayer.get(attemptKey);
      if (!attempt || !attempt.questionIds.includes(questionId)) {
        throw new Error('Tentativa de quiz inválida ou expirada');
      }
      if (attempt.answeredQuestionIds.includes(questionId)) {
        throw new Error('Questão já respondida neste quiz');
      }

      const previousAnswers = SpreadsheetService.readAll(CONFIG.SHEETS.ANSWERS);
      const alreadyPersisted = previousAnswers.some(answer =>
        answer.user_id === userId &&
        answer.quiz_id === quizId &&
        answer.question_id === questionId
      );
      if (alreadyPersisted) {
        throw new Error('Questão já respondida neste quiz');
      }

      // Busca a questão
      const allQuestions = SpreadsheetService.readAll(CONFIG.SHEETS.QUESTIONS);
      const question = allQuestions.find(q => q.question_id === questionId);

      if (!question) {
        throw new Error('Questão não encontrada');
      }

      // Verifica resposta
      const isCorrect =
        String(selectedAnswer).toLowerCase() ===
        String(question.correct_answer).toLowerCase();

      // Calcula XP
      const xpEarned = isCorrect
        ? CONFIG.GAME.XP_PER_CORRECT_ANSWER
        : CONFIG.GAME.XP_PER_WRONG_ANSWER;

      // Registra resposta
      const answer = {
        answer_id: IdUtil.uuid(),
        user_id: userId,
        question_id: questionId,
        selected_answer: selectedAnswer,
        is_correct: String(isCorrect),
        xp_earned: xpEarned,
        answered_at: DateUtil.nowIso(),
        quiz_id: quizId,
      };

      SpreadsheetService.appendRow(CONFIG.SHEETS.ANSWERS, answer);

      // Adiciona XP ao perfil
      PlayerProfileService.addXp(userId, xpEarned);
      attempt.answeredQuestionIds.push(questionId);
      CacheLayer.put(attemptKey, attempt, 21600);

      LoggerService.debug('Resposta registrada', {
        user_id: userId,
        question_id: questionId,
        is_correct: isCorrect,
        xp_earned: xpEarned,
      });

      // Texto da alternativa correta (para feedback "por quê" em toda resposta).
      const correctKey = String(question.correct_answer).toLowerCase();
      const correctText = question['option_' + correctKey] || '';

      return {
        isCorrect: isCorrect,
        xpEarned: xpEarned,
        explanation: question.explanation || '',
        concept: (question.concept || '').toString().trim(),
        correctAnswer: correctKey,
        correctText: correctText,
      };
    } catch (e) {
      LoggerService.error('Erro ao processar resposta', e);
      throw e;
    } finally {
      lock.releaseLock();
    }
  },

  _attemptKey(userId, quizId) {
    return CacheLayer.makeKey('quiz_attempt', `${userId}:${quizId}`);
  },

  /**
   * Finaliza quiz e retorna score
   * @param {string} userId
   * @param {string} quizId
   * @returns {Object} { score, maxScore, percentage, totalXp }
   */
  finishQuiz(userId, quizId) {
    try {
      const allAnswers = SpreadsheetService.readAll(CONFIG.SHEETS.ANSWERS);
      const quizAnswers = allAnswers.filter(
        a => a.user_id === userId && a.quiz_id === quizId
      );

      if (quizAnswers.length === 0) {
        throw new Error('Nenhuma resposta encontrada para este quiz');
      }

      const correctCount = quizAnswers.filter(
        a => a.is_correct === 'true' || a.is_correct === true
      ).length;
      const totalCount = quizAnswers.length;
      const percentage = Math.round((correctCount / totalCount) * 100);
      const totalXp = quizAnswers.reduce((sum, a) => sum + parseInt(a.xp_earned || 0, 10), 0);

      // Registra score
      const score = {
        score_id: IdUtil.uuid(),
        user_id: userId,
        quiz_id: quizId,
        score: correctCount,
        max_score: totalCount,
        percentage: percentage,
        achieved_at: DateUtil.nowIso(),
      };

      SpreadsheetService.appendRow(CONFIG.SHEETS.SCORES, score);

      LoggerService.info('Quiz finalizado', {
        user_id: userId,
        quiz_id: quizId,
        score: correctCount,
        max_score: totalCount,
      });

      return {
        score: correctCount,
        maxScore: totalCount,
        percentage: percentage,
        totalXp: totalXp,
      };
    } catch (e) {
      LoggerService.error('Erro ao finalizar quiz', e);
      throw e;
    }
  },

  /**
   * Embaralha array (Fisher-Yates)
   * @private
   */
  _shuffle(arr) {
    const shuffled = [...arr];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
  },
};
